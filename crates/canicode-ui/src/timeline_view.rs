use std::time::{Duration, Instant};

pub use crate::projection::RowKey;
use crate::{
    perf_metrics::probe,
    timeline_projector::{Skeleton, TimelineProjector},
};

pub const FRAME_UPDATES: usize = 16;
pub const FRAME_TIME: Duration = Duration::from_millis(4);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Presentation {
    VulkanMailbox,
    VulkanFifo,
    GlesFifo,
}

/// Probe each backend at most once; `Some` means a compatible surface, the bool is Mailbox support.
pub fn select_presentation(
    wayland: bool,
    vulkan: impl FnOnce() -> Option<bool>,
    gles: impl FnOnce() -> bool,
) -> Option<Presentation> {
    match vulkan() {
        Some(true) if wayland => Some(Presentation::VulkanMailbox),
        Some(_) => Some(Presentation::VulkanFifo),
        None => gles().then_some(Presentation::GlesFifo),
    }
}

#[cfg(any(test, not(target_family = "wasm")))]
fn budgeted(mut elapsed: impl FnMut() -> Duration, mut update: impl FnMut() -> bool) -> usize {
    let mut count = 0;
    while count < FRAME_UPDATES && elapsed() < FRAME_TIME && update() {
        count += 1;
    }
    count
}

/// Call once per compositor callback. Stale completions and height invalidations consume the same budget.
pub fn apply_frame(projector: &mut TimelineProjector, mut invalidate: impl FnMut(usize)) -> usize {
    let mut update = || {
        let Some(index) = projector.try_apply() else {
            return false;
        };
        if let Some(i) = index {
            invalidate(i);
        }
        true
    };
    // Browser preparation runs inline and std::time::Instant traps on wasm32-unknown-unknown.
    #[cfg(target_family = "wasm")]
    let count = usize::from(update());
    #[cfg(not(target_family = "wasm"))]
    let start = Instant::now();
    #[cfg(not(target_family = "wasm"))]
    let count = budgeted(|| start.elapsed(), &mut update);
    probe!("frame_updates", count);
    #[cfg(not(target_family = "wasm"))]
    probe!("frame_ns", start.elapsed().as_nanos());
    count
}

#[derive(Default)]
pub struct Elapsed {
    running_since: Option<Instant>,
    pub seconds: u64,
}
impl Elapsed {
    pub fn start(&mut self, since: Instant) {
        self.running_since = Some(since);
        self.seconds = 0;
    }
    pub fn tick(&mut self, now: Instant) -> bool {
        let Some(since) = self.running_since else {
            return false;
        };
        self.seconds = now.saturating_duration_since(since).as_secs();
        probe!("elapsed_tick", self.seconds);
        true
    }
    pub fn settle(&mut self) {
        self.running_since = None;
    }
}

/// Folded rows may cross more than one gap. Uncovered seams become footer entries.
pub fn skeletons(
    rows: impl IntoIterator<Item = (std::sync::Arc<RowKey>, u64)>,
    gaps: &[crate::projection::ThreadHistoryGap],
) -> Vec<Skeleton> {
    let mut gaps = gaps.iter().peekable();
    let rows = rows.into_iter();
    let mut result = Vec::with_capacity(rows.size_hint().0 + gaps.len());
    for (key, end) in rows {
        while let Some(gap) = gaps.next_if(|g| g.ordinal <= end) {
            result.push(Skeleton::Gap(gap.clone().into()));
        }
        result.push(Skeleton::Row(key));
    }
    result.extend(gaps.cloned().map(|g| Skeleton::Gap(g.into())));
    result
}

#[cfg(any(feature = "gpui", test))]
fn anchor(old: &[Skeleton], new: &[Skeleton], index: usize) -> Option<usize> {
    let row = old.get(index)?;
    new.iter().position(|r| r == row).or_else(|| match row {
        Skeleton::Gap(g) => new
            .iter()
            .position(|r| matches!(r, Skeleton::Row(k) if **k == g.seam)),
        _ => None,
    })
}

#[cfg(feature = "gpui")]
pub use native::TimelineView;

#[cfg(feature = "gpui")]
mod native {
    use super::*;
    use crate::{
        projection::ThreadHistoryGap,
        timeline_projector::{Block, PreparedRow},
    };
    use gpui::{
        AnyElement, App, Context, FollowMode, HighlightStyle, ListAlignment, ListOffset, ListState,
        SharedString, StyledText, Task, Window, div, img, list, prelude::*, px, rgb,
    };
    use std::{ops::Range, rc::Rc};

    type GapRenderer = dyn Fn(&ThreadHistoryGap, &mut Window, &mut App) -> AnyElement;
    pub struct TimelineView {
        rows: Vec<Skeleton>,
        list: ListState,
        viewport: Range<usize>,
        projector: TimelineProjector,
        gap: Rc<GapRenderer>,
        scheduled: bool,
        elapsed: Elapsed,
        timer: Option<Task<()>>,
        _ready: Task<()>,
    }

    impl TimelineView {
        pub fn new(
            projector: TimelineProjector,
            gap: impl Fn(&ThreadHistoryGap, &mut Window, &mut App) -> AnyElement + 'static,
            window: &mut Window,
            cx: &mut Context<Self>,
        ) -> Self {
            let list = ListState::new(0, ListAlignment::Bottom, px(0.));
            list.set_follow_mode(FollowMode::Tail);
            list.set_scroll_handler(cx.listener(|this, event: &gpui::ListScrollEvent, _, _| {
                if this.viewport != event.visible_range {
                    this.viewport = event.visible_range.clone();
                    this.projector.project(&this.rows, this.viewport.clone());
                }
            }));
            let wake = projector.ready();
            let ready = cx.spawn_in(window, async move |this, cx| {
                while wake.recv().await.is_ok() {
                    if !matches!(
                        cx.update(
                            |window, app| this.update(app, |view, cx| view.schedule(window, cx))
                        ),
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                }
            });
            Self {
                rows: vec![],
                list,
                projector,
                viewport: 0..0,
                gap: Rc::new(gap),
                scheduled: false,
                elapsed: Elapsed::default(),
                timer: None,
                _ready: ready,
            }
        }

        fn schedule(&mut self, window: &mut Window, cx: &mut Context<Self>) {
            if self.scheduled || !self.projector.pending() {
                return;
            }
            self.scheduled = true;
            cx.on_next_frame(window, |this, window, cx| {
                this.scheduled = false;
                let mut dirty = false;
                apply_frame(&mut this.projector, |i| {
                    this.list.remeasure_items(i..i + 1);
                    dirty = true;
                });
                if dirty {
                    cx.notify();
                }
                this.schedule(window, cx);
            });
        }

        pub fn set_running(&mut self, since: Option<Instant>, cx: &mut Context<Self>) {
            if since == self.elapsed.running_since {
                return;
            }
            self.timer = None;
            self.elapsed.settle();
            if let Some(since) = since {
                self.elapsed.start(since);
                self.timer = Some(cx.spawn(async move |this, cx| {
                    loop {
                        cx.background_executor().timer(Duration::from_secs(1)).await;
                        if this
                            .update(cx, |view, cx| {
                                if view.elapsed.tick(Instant::now()) {
                                    cx.notify();
                                }
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                }));
            }
            cx.notify();
        }

        pub fn projector(&mut self) -> &mut TimelineProjector {
            &mut self.projector
        }

        /// Preserve GPUI's measured prefix/suffix and anchor the visible key, not its old index.
        pub fn replace(
            &mut self,
            rows: Vec<Skeleton>,
            initial_viewport: Range<usize>,
            cx: &mut Context<Self>,
        ) {
            let old = &self.rows;
            let top = self.list.logical_scroll_top();
            let follow = self.list.is_following_tail();
            let prefix = old.iter().zip(&rows).take_while(|(a, b)| a == b).count();
            let suffix = old[prefix..]
                .iter()
                .rev()
                .zip(rows[prefix..].iter().rev())
                .take_while(|(a, b)| a == b)
                .count();
            let removed = prefix..old.len() - suffix;
            let inserted = rows.len() - prefix - suffix;
            if !removed.is_empty() || inserted > 0 {
                self.list.splice(removed, inserted);
            }
            if !follow && let Some(item_ix) = anchor(old, &rows, top.item_ix) {
                self.list.scroll_to(ListOffset { item_ix, ..top });
                self.viewport = item_ix..(item_ix + self.viewport.len()).min(rows.len());
            } else {
                self.viewport = initial_viewport;
            }
            self.rows = rows;
            self.projector.project(&self.rows, self.viewport.clone());
            cx.notify();
        }
    }

    fn content(row: &PreparedRow) -> impl IntoElement {
        div()
            .flex()
            .flex_col()
            .w_full()
            .gap_1()
            .children(row.blocks.iter().map(|block| {
                match block {
                    Block::Text { text, spans } => {
                        StyledText::new(SharedString::from(text.clone()))
                            .with_highlights(spans.iter().map(|s| {
                                (
                                    s.range.clone(),
                                    HighlightStyle {
                                        color: Some(rgb(s.rgb).into()),
                                        ..Default::default()
                                    },
                                )
                            }))
                            .into_any_element()
                    }
                    Block::Graphic(image) => div()
                        .bg(rgb(0xf6f7fa))
                        .rounded_md()
                        .p_2()
                        .child(img(image.clone()).max_w_full())
                        .into_any_element(),
                }
            }))
    }

    impl Render for TimelineView {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let view = cx.entity();
            let timeline = list(self.list.clone(), move |ix, window, cx| {
                let this = view.read(cx);
                match &this.rows[ix] {
                    Skeleton::Gap(gap) => {
                        let (render, gap) = (this.gap.clone(), gap.clone());
                        render(&gap, window, cx)
                    }
                    Skeleton::Row(key) => {
                        let id =
                            format!("{}:{}{}", key.source.as_str().len(), key.source, key.item);
                        let row = div().id(id).w_full().py_2();
                        if let Some(ready) = this.projector.prepared(key) {
                            row.child(content(ready)).into_any_element()
                        } else {
                            row.h(px(48.))
                                .child(div().rounded_sm().h(px(12.)).w_2_3().bg(rgb(0x454954)))
                                .into_any_element()
                        }
                    }
                }
            })
            .flex_1()
            .w_full();
            div()
                .size_full()
                .flex()
                .flex_col()
                .child(timeline)
                .when(self.timer.is_some(), |el| {
                    el.child(format!("{}s", self.elapsed.seconds))
                })
        }
    }
}

#[cfg(test)]
mod projection_tests {
    use super::*;
    #[test]
    fn frame_stops_before_update_seventeen_or_at_four_ms() {
        assert_eq!(budgeted(|| Duration::ZERO, || true), 16);
        let calls = std::cell::Cell::new(0);
        assert_eq!(
            budgeted(
                || Duration::from_millis(calls.get()),
                || {
                    calls.set(calls.get() + 2);
                    true
                }
            ),
            2
        );
        assert_eq!(calls.get(), 4);
    }
    #[test]
    fn settlement_cancels_even_an_already_queued_tick() {
        let now = Instant::now();
        let mut clock = Elapsed::default();
        clock.start(now);
        assert!(clock.tick(now + Duration::from_secs(2)));
        clock.settle();
        for n in 3..20 {
            assert!(!clock.tick(now + Duration::from_secs(n)));
        }
        assert_eq!(clock.seconds, 2);
    }
    #[test]
    fn wayland_prefers_mailbox_and_fallback_is_single_attempt() {
        assert_eq!(
            select_presentation(true, || Some(true), || panic!()),
            Some(Presentation::VulkanMailbox)
        );
        assert_eq!(
            select_presentation(true, || Some(false), || panic!()),
            Some(Presentation::VulkanFifo)
        );
        assert_eq!(
            select_presentation(false, || Some(true), || panic!()),
            Some(Presentation::VulkanFifo)
        );
        assert_eq!(
            select_presentation(true, || None, || true),
            Some(Presentation::GlesFifo)
        );
        assert_eq!(select_presentation(true, || None, || false), None);
    }
    #[test]
    fn prepend_and_gap_fill_retain_visible_identity() {
        use crate::projection::ThreadHistoryGap;
        use canicode_protocol::primitives::{ThreadId, TrimmedNonEmptyString, TurnItemId};
        let key = |n: u64| {
            std::sync::Arc::new(RowKey {
                source: ThreadId::new("thread").unwrap(),
                item: TurnItemId::new(n.to_string()).unwrap(),
            })
        };
        let gap = ThreadHistoryGap {
            cursor: TrimmedNonEmptyString::new("gap").unwrap(),
            seam: (*key(8)).clone(),
            ordinal: 8,
            after_ordinal: Some(3),
        };
        let old = skeletons([(key(3), 3), (key(8), 8)], &[gap]);
        let new = skeletons((0..10).map(|i| (key(i), i)), &[]);
        assert_eq!(anchor(&old, &new, 0), Some(3));
        assert_eq!(anchor(&old, &new, 1), Some(8));
        assert_eq!(anchor(&old, &new, 2), Some(8));
    }
}
