use std::{
    mem::{size_of, size_of_val},
    ops::Range,
    sync::{
        Arc, LazyLock, Weak,
        atomic::{AtomicU64, Ordering},
    },
};

use async_channel::{Receiver, Sender};
use hashlink::LinkedHashMap;
use markdown::{ParseOptions, mdast::Node};
use syntect::{
    easy::HighlightLines, highlighting::ThemeSet, parsing::SyntaxSet, util::LinesWithEndings,
};
use t3_client::row_models::{TimelineBlock, TimelineRowModel};

use crate::{
    perf_metrics::probe,
    projection::{RowKey, ThreadHistoryGap},
};

const MIB: usize = 1 << 20;
pub const MAX_PREPARED_BYTES: usize = 64 * MIB;
pub const MAX_PREPARED_ROWS: usize = 256;
pub const MAX_GRAPHIC_CACHE_ENTRIES: usize = 128;
pub const OVERSCAN: usize = 8;

#[derive(Clone, Copy, Debug)]
pub enum Platform {
    Desktop,
    Web,
    Android,
}
impl Platform {
    pub const fn bytes(self) -> usize {
        match self {
            Self::Desktop => 256 * MIB,
            Self::Web => 128 * MIB,
            Self::Android => 64 * MIB,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Skeleton {
    Row(Arc<RowKey>),
    Gap(Arc<ThreadHistoryGap>),
}

#[derive(Debug)]
pub struct Span {
    pub range: Range<usize>,
    pub rgb: u32,
}

#[cfg(feature = "gpui")]
pub type Graphic = Arc<gpui::RenderImage>;
#[cfg(not(feature = "gpui"))]
pub type Graphic = Box<[u8]>;

pub enum Block {
    Text { text: Arc<str>, spans: Box<[Span]> },
    Graphic(Graphic),
}

#[derive(Default)]
pub struct PreparedRow {
    pub blocks: Vec<Block>,
    graphic_bytes: usize,
    graphics: usize,
}

impl PreparedRow {
    fn text(&mut self, text: &str) {
        if !text.is_empty() {
            self.blocks.push(Block::Text {
                text: text.into(),
                spans: Box::default(),
            });
        }
    }

    fn graphic(&mut self, svg: Option<String>, source: &str) {
        let Some(svg) = svg else {
            return self.text(source);
        };
        // Keep decoded pixels in this LRU, not a second, unbounded GPUI asset cache.
        #[cfg(feature = "gpui")]
        let (image, bytes) = {
            static RENDERER: LazyLock<gpui::SvgRenderer> =
                LazyLock::new(|| gpui::SvgRenderer::new(Arc::new(())));
            let Ok(image) = RENDERER.render_single_frame(svg.as_bytes(), 1.) else {
                return self.text(source);
            };
            let bytes = size_of::<gpui::RenderImage>()
                + 2 * size_of::<usize>()
                + image.as_bytes(0).map_or(0, <[u8]>::len);
            (image, bytes)
        };
        #[cfg(not(feature = "gpui"))]
        let (image, bytes) = {
            let bytes = svg.len();
            (svg.into_bytes().into_boxed_slice(), bytes)
        };
        if self.graphic_bytes + bytes > MAX_PREPARED_BYTES {
            return self.text(source);
        }
        self.graphic_bytes += bytes;
        self.graphics += 1;
        self.blocks.push(Block::Graphic(image));
    }

    fn code(&mut self, language: &str, source: &str) {
        if language == "mermaid" {
            if self.graphics == MAX_GRAPHIC_CACHE_ENTRIES {
                return self.text(source);
            }
            return self.graphic(
                pelago::render(source, &Default::default())
                    .ok()
                    .map(|r| r.svg),
                source,
            );
        }
        let mut spans = Vec::new();
        if matches!(language, "diff" | "patch") {
            let mut start = 0;
            for line in LinesWithEndings::from(source) {
                let rgb = match line.as_bytes().first() {
                    Some(b'+') => 0x58ab75,
                    Some(b'-') => 0xe36d75,
                    Some(b'@') => 0x709bdb,
                    _ => {
                        start += line.len();
                        continue;
                    }
                };
                spans.push(Span {
                    range: start..start + line.len(),
                    rgb,
                });
                start += line.len();
            }
        } else {
            static SYNTAX: LazyLock<SyntaxSet> = LazyLock::new(SyntaxSet::load_defaults_newlines);
            static THEMES: LazyLock<ThemeSet> = LazyLock::new(ThemeSet::load_defaults);
            let Some(syntax) = SYNTAX.find_syntax_by_token(language) else {
                return self.text(source);
            };
            let mut highlighter = HighlightLines::new(syntax, &THEMES.themes["base16-ocean.dark"]);
            let mut start = 0;
            for line in LinesWithEndings::from(source) {
                let Ok(pieces) = highlighter.highlight_line(line, &SYNTAX) else {
                    return self.text(source);
                };
                for (style, part) in pieces {
                    let c = style.foreground;
                    let rgb = u32::from_be_bytes([0, c.r, c.g, c.b]);
                    spans.push(Span {
                        range: start..start + part.len(),
                        rgb,
                    });
                    start += part.len();
                }
            }
        }
        self.blocks.push(Block::Text {
            text: source.into(),
            spans: spans.into_boxed_slice(),
        });
    }

    fn math(&mut self, source: &str, display: bool) {
        use ratex_layout::{LayoutOptions, layout, to_display_list, validate_layout};
        use ratex_types::math_style::MathStyle;
        if self.graphics == MAX_GRAPHIC_CACHE_ENTRIES {
            return self.text(source);
        }
        let style = if display {
            MathStyle::Display
        } else {
            MathStyle::Text
        };
        let svg = ratex_parser::parser::parse(source).ok().and_then(|ast| {
            let scene = layout(&ast, &LayoutOptions::default().with_style(style));
            validate_layout(&scene).ok()?;
            Some(ratex_svg::render_to_svg(
                &to_display_list(&scene),
                &ratex_svg::SvgOptions {
                    embed_glyphs: true,
                    ..Default::default()
                },
            ))
        });
        self.graphic(svg, source);
    }

    fn markdown(&mut self, source: &str) {
        let mut opts = ParseOptions::gfm();
        opts.constructs.math_flow = true;
        opts.constructs.math_text = true;
        let Ok(Node::Root(root)) = markdown::to_mdast(source, &opts) else {
            return self.text(source);
        };
        for node in root.children {
            match node {
                Node::Code(code) => self.code(code.lang.as_deref().unwrap_or(""), &code.value),
                Node::Math(math) => self.math(&math.value, true),
                Node::Paragraph(p)
                    if p.children.iter().any(|n| matches!(n, Node::InlineMath(_))) =>
                {
                    for n in p.children {
                        if let Node::InlineMath(math) = n {
                            self.math(&math.value, false);
                        } else {
                            self.text(&n.to_string());
                        }
                    }
                }
                other => self.text(&other.to_string()),
            }
        }
    }

    fn prepare(model: &TimelineRowModel) -> Self {
        let mut row = Self::default();
        for block in &model.blocks {
            match block {
                TimelineBlock::MarkdownText { text } => row.markdown(text),
                TimelineBlock::CodeBlock {
                    language, source, ..
                } => row.code(language, source),
                TimelineBlock::MathBlock {
                    latex,
                    display_mode,
                    ..
                } => row.math(latex, *display_mode),
                TimelineBlock::DiagramBlock { format, source, .. } => row.code(format, source),
                TimelineBlock::TerminalBlock { title, .. } => row.text(title),
            }
        }
        row
    }

    fn cost(&self) -> Cost {
        let mut bytes = size_of::<Prepared>() + self.blocks.capacity() * size_of::<Block>();
        for block in &self.blocks {
            if let Block::Text { text, spans } = block {
                bytes += text.len() + 2 * size_of::<usize>() + size_of_val(&**spans);
            }
        }
        Cost {
            bytes: bytes + self.graphic_bytes,
            graphics: self.graphics,
        }
    }
}

fn source_bytes(key: &RowKey, row: &TimelineRowModel) -> usize {
    let mut bytes = size_of::<Source>()
        + size_of::<TimelineRowModel>()
        + size_of::<RowKey>()
        + key.source.as_str().len()
        + key.item.as_str().len()
        + 4 * size_of::<usize>()
        + row.id.capacity()
        + row.author_label.capacity()
        + row.timestamp_label.capacity()
        + row.blocks.capacity() * size_of::<TimelineBlock>();
    for block in &row.blocks {
        bytes += match block {
            TimelineBlock::MarkdownText { text } => text.capacity(),
            TimelineBlock::CodeBlock {
                language,
                source,
                tokens,
            } => {
                language.capacity()
                    + source.capacity()
                    + tokens.capacity() * size_of::<t3_client::row_models::HighlightToken>()
                    + tokens
                        .iter()
                        .map(|t| t.kind.capacity() + t.text.capacity())
                        .sum::<usize>()
            }
            TimelineBlock::MathBlock {
                latex,
                rendered_text,
                ..
            } => latex.capacity() + rendered_text.capacity(),
            TimelineBlock::DiagramBlock {
                format,
                source,
                title,
                nodes,
                edges,
            } => {
                format.capacity()
                    + source.capacity()
                    + title.capacity()
                    + nodes.capacity() * size_of::<String>()
                    + nodes.iter().map(String::capacity).sum::<usize>()
                    + edges.capacity() * size_of::<(usize, usize, String)>()
                    + edges.iter().map(|e| e.2.capacity()).sum::<usize>()
            }
            TimelineBlock::TerminalBlock {
                terminal_id, title, ..
            } => terminal_id.capacity() + title.capacity(),
        };
    }
    bytes
}

struct Source {
    model: Arc<TimelineRowModel>,
    bytes: usize,
    unsynced: bool,
}
struct Cost {
    bytes: usize,
    graphics: usize,
}
struct Prepared {
    row: PreparedRow,
    cost: Cost,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheMetrics {
    pub bytes: usize,
    pub prepared_bytes: usize,
    pub rows: usize,
    pub graphics: usize,
    pub evictions: u64,
    pub rejected: u64,
    pub stale: u64,
}

struct Cache {
    sources: LinkedHashMap<Arc<RowKey>, Source>,
    prepared: LinkedHashMap<Arc<RowKey>, Prepared>,
    ceiling: usize,
    pinned: usize,
    metrics: CacheMetrics,
}

impl Cache {
    fn new(ceiling: usize) -> Self {
        Self {
            sources: LinkedHashMap::new(),
            prepared: LinkedHashMap::new(),
            ceiling,
            pinned: 0,
            metrics: CacheMetrics::default(),
        }
    }

    fn forget_prepared(&mut self, key: &RowKey) {
        if let Some(old) = self.prepared.remove(key) {
            self.metrics.bytes -= old.cost.bytes;
            self.metrics.prepared_bytes -= old.cost.bytes;
            self.metrics.graphics -= old.cost.graphics;
            self.metrics.rows -= 1;
        }
    }

    fn forget_source(&mut self, key: &RowKey) {
        self.forget_prepared(key);
        if let Some(old) = self.sources.remove(key) {
            self.metrics.bytes -= old.bytes;
            if old.unsynced {
                self.pinned -= old.bytes;
            }
        }
    }

    fn supply(&mut self, key: Arc<RowKey>, model: Arc<TimelineRowModel>, unsynced: bool) -> bool {
        let bytes = source_bytes(&key, &model);
        let old = self.sources.get(&key);
        let replacing = old.filter(|s| s.unsynced).map_or(0, |s| s.bytes);
        if (replacing > 0 && !unsynced) || bytes > self.ceiling - (self.pinned - replacing) {
            self.metrics.rejected += 1;
            return false;
        }
        if old.is_some_and(|s| Arc::ptr_eq(&s.model, &model) && s.unsynced == unsynced) {
            self.touch(&key);
            return true;
        }
        self.forget_source(&key);
        self.make_room(bytes, None);
        self.sources.insert(
            key,
            Source {
                model,
                bytes,
                unsynced,
            },
        );
        self.metrics.bytes += bytes;
        if unsynced {
            self.pinned += bytes;
        }
        true
    }

    fn make_room(&mut self, bytes: usize, keep: Option<&RowKey>) {
        while self.metrics.bytes + bytes > self.ceiling {
            if let Some(key) = self
                .sources
                .iter()
                .find(|(k, s)| !s.unsynced && Some(k.as_ref()) != keep)
                .map(|(k, _)| k.clone())
            {
                self.forget_source(&key);
            } else if let Some((victim, _)) = self.prepared.front() {
                // Only derived data can be reclaimed from a pinned source.
                self.forget_prepared(&victim.clone());
            } else {
                unreachable!("admission reserves pinned sources before eviction");
            }
            self.metrics.evictions += 1;
        }
    }

    fn touch(&mut self, key: &RowKey) {
        self.sources.to_back(key);
        self.prepared.to_back(key);
    }

    fn admit(&mut self, key: Arc<RowKey>, entry: Prepared) -> bool {
        let cost = &entry.cost;
        let Some(source) = self.sources.get(&key) else {
            return false;
        };
        let reserved = self.pinned + if source.unsynced { 0 } else { source.bytes };
        if cost.bytes > MAX_PREPARED_BYTES
            || cost.graphics > MAX_GRAPHIC_CACHE_ENTRIES
            || cost.bytes > self.ceiling - reserved
        {
            self.metrics.rejected += 1;
            return false;
        }
        self.forget_prepared(&key);
        while self.metrics.rows >= MAX_PREPARED_ROWS
            || self.metrics.graphics + cost.graphics > MAX_GRAPHIC_CACHE_ENTRIES
            || self.metrics.prepared_bytes + cost.bytes > MAX_PREPARED_BYTES
        {
            let Some((victim, _)) = self.prepared.front() else {
                return false;
            };
            self.forget_prepared(&victim.clone());
            self.metrics.evictions += 1;
        }
        self.make_room(cost.bytes, Some(&key));
        self.metrics.rows += 1;
        self.metrics.graphics += cost.graphics;
        self.metrics.bytes += cost.bytes;
        self.metrics.prepared_bytes += cost.bytes;
        self.sources.to_back(&key);
        self.prepared.insert(key, entry);
        probe!("cache_bytes", self.metrics.bytes);
        probe!("prepared_bytes", self.metrics.prepared_bytes);
        probe!("prepared_rows", self.metrics.rows);
        probe!("graphic_entries", self.metrics.graphics);
        probe!("evictions", self.metrics.evictions);
        true
    }
}

struct Job {
    key: Arc<RowKey>,
    index: usize,
    model: Weak<TimelineRowModel>,
}
#[derive(Default)]
struct Batch {
    generation: u64,
    jobs: std::vec::IntoIter<Job>,
}
struct Update {
    generation: u64,
    job: Job,
    prepared: Prepared,
}

#[cfg(not(target_family = "wasm"))]
fn worker(
    active_generation: Arc<AtomicU64>,
    requests: Receiver<Batch>,
    out: Sender<Update>,
    wake: Sender<()>,
) {
    while let Ok(Batch { generation, jobs }) = requests.recv_blocking() {
        for job in jobs {
            if generation != active_generation.load(Ordering::Acquire) {
                break;
            }
            let Some(model) = job.model.upgrade() else {
                continue;
            };
            let row = PreparedRow::prepare(&model);
            if generation != active_generation.load(Ordering::Acquire) {
                break;
            }
            let prepared = Prepared {
                cost: row.cost(),
                row,
            };
            if out
                .send_blocking(Update {
                    generation,
                    job,
                    prepared,
                })
                .is_err()
            {
                return;
            }
            let _ = wake.try_send(());
        }
    }
}

type SourceLookup = dyn Fn(&RowKey) -> Option<Arc<TimelineRowModel>> + Send + Sync;

pub struct TimelineProjector {
    active_generation: Arc<AtomicU64>,
    #[cfg(not(target_family = "wasm"))]
    requests: Sender<Batch>,
    #[cfg(not(target_family = "wasm"))]
    results: Receiver<Update>,
    #[cfg(target_family = "wasm")]
    batch: Batch,
    #[cfg(target_family = "wasm")]
    notify: Sender<()>,
    wake: Receiver<()>,
    cache: Cache,
    lookup: Option<Box<SourceLookup>>,
}

impl TimelineProjector {
    pub fn new(platform: Platform) -> std::io::Result<Self> {
        let active_generation = Arc::new(AtomicU64::new(0));
        let (notify, wake) = async_channel::bounded(1);
        #[cfg(not(target_family = "wasm"))]
        let (requests, results) = {
            let (requests, batches) = async_channel::bounded(1);
            let (out, results) = async_channel::bounded(1);
            let generation = active_generation.clone();
            std::thread::Builder::new()
                .name("timeline-prepare".into())
                .spawn(move || worker(generation, batches, out, notify))?;
            (requests, results)
        };
        Ok(Self {
            active_generation,
            #[cfg(not(target_family = "wasm"))]
            requests,
            #[cfg(not(target_family = "wasm"))]
            results,
            #[cfg(target_family = "wasm")]
            batch: Batch::default(),
            #[cfg(target_family = "wasm")]
            notify,
            wake,
            cache: Cache::new(platform.bytes()),
            lookup: None,
        })
    }

    /// Resolve cold or evicted rows from the owner's in-memory projection. No I/O on scroll.
    pub fn set_source_lookup(
        &mut self,
        lookup: impl Fn(&RowKey) -> Option<Arc<TimelineRowModel>> + Send + Sync + 'static,
    ) {
        self.lookup = Some(Box::new(lookup));
    }

    /// False leaves the caller's work authoritative: admission would overwrite or displace unsynced data.
    pub fn supply(
        &mut self,
        key: Arc<RowKey>,
        model: &Arc<TimelineRowModel>,
        unsynced: bool,
    ) -> bool {
        self.cache.supply(key, model.clone(), unsynced)
    }

    pub fn acknowledge(&mut self, key: &RowKey, version: &Arc<TimelineRowModel>) {
        if let Some(s) = self.cache.sources.get_mut(key)
            && s.unsynced
            && Arc::ptr_eq(&s.model, version)
        {
            s.unsynced = false;
            self.cache.pinned -= s.bytes;
        }
    }

    /// The caller can paint all skeletons immediately. Offscreen rows stay cold until scrolled into range.
    pub fn project(&mut self, rows: &[Skeleton], viewport: Range<usize>) {
        let generation = self.active_generation.fetch_add(1, Ordering::AcqRel) + 1;
        let end = viewport.end.min(rows.len());
        let start = viewport.start.min(end);
        let mut jobs = Vec::new();
        for index in (start..end)
            .chain((start.saturating_sub(OVERSCAN)..start).rev())
            .chain(end..(end + OVERSCAN).min(rows.len()))
            .take(MAX_PREPARED_ROWS)
        {
            let Skeleton::Row(key) = &rows[index] else {
                continue;
            };
            if !self.cache.sources.contains_key(key)
                && let Some(model) = self.lookup.as_ref().and_then(|lookup| lookup(key))
            {
                self.cache.supply(key.clone(), model, false);
            }
            self.cache.touch(key);
            if !self.cache.prepared.contains_key(key)
                && let Some(src) = self.cache.sources.get(key)
            {
                jobs.push(Job {
                    key: key.clone(),
                    index,
                    model: Arc::downgrade(&src.model),
                });
            }
        }
        probe!("active_generation", generation);
        let batch = Batch {
            generation,
            jobs: jobs.into_iter(),
        };
        #[cfg(not(target_family = "wasm"))]
        let _ = self.requests.force_send(batch);
        #[cfg(target_family = "wasm")]
        {
            // Replace stale work; prepare only as many rows as the frame drain requests.
            self.batch = batch;
            if self.pending() {
                let _ = self.notify.try_send(());
            }
        }
    }

    pub fn ready(&self) -> Receiver<()> {
        self.wake.clone()
    }
    pub fn metrics(&self) -> CacheMetrics {
        self.cache.metrics
    }
    pub fn prepared(&self, key: &RowKey) -> Option<&PreparedRow> {
        self.cache.prepared.get(key).map(|p| &p.row)
    }

    fn apply(&mut self, update: Update) -> Option<usize> {
        let Update {
            generation,
            job,
            prepared,
        } = update;
        if generation != self.active_generation.load(Ordering::Acquire)
            || !self
                .cache
                .sources
                .get(&job.key)
                .is_some_and(|s| std::ptr::eq(Arc::as_ptr(&s.model), job.model.as_ptr()))
        {
            self.cache.metrics.stale += 1;
            probe!("stale", self.cache.metrics.stale);
            return None;
        }
        self.cache.admit(job.key, prepared).then_some(job.index)
    }

    pub(crate) fn try_apply(&mut self) -> Option<Option<usize>> {
        #[cfg(not(target_family = "wasm"))]
        let update = self.results.try_recv().ok()?;
        #[cfg(target_family = "wasm")]
        let update = {
            let job = self.batch.jobs.next()?;
            let Some(model) = job.model.upgrade() else {
                return Some(None);
            };
            let row = PreparedRow::prepare(&model);
            Update {
                generation: self.batch.generation,
                job,
                prepared: Prepared {
                    cost: row.cost(),
                    row,
                },
            }
        };
        Some(self.apply(update))
    }
    pub fn pending(&self) -> bool {
        #[cfg(not(target_family = "wasm"))]
        {
            !self.results.is_empty()
        }
        #[cfg(target_family = "wasm")]
        {
            self.batch.jobs.len() != 0
        }
    }
}

#[cfg(not(target_family = "wasm"))]
impl Drop for TimelineProjector {
    fn drop(&mut self) {
        self.active_generation.fetch_add(1, Ordering::Release);
        self.requests.close();
        self.results.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use canicode_protocol::primitives::{ThreadId, TurnItemId};
    use t3_client::fixtures::sample_timeline_rows;

    fn key(i: usize) -> Arc<RowKey> {
        Arc::new(RowKey {
            source: ThreadId::new("same").unwrap(),
            item: TurnItemId::new(format!("{i:04}")).unwrap(),
        })
    }

    #[test]
    fn first_limit_evicts_lru_not_most_recent_and_replacement_does_not_double_count() {
        let model = Arc::new(sample_timeline_rows().remove(0));
        for (limit, bytes, graphics) in
            [(256, 150, 0), (128, 300, 1), (2, MAX_PREPARED_BYTES / 2, 0)]
        {
            let mut cache = Cache::new(Platform::Desktop.bytes());
            let entry = || Prepared {
                cost: Cost { bytes, graphics },
                row: PreparedRow::default(),
            };
            for i in 0..limit {
                assert!(cache.supply(key(i), model.clone(), false));
                assert!(cache.admit(key(i), entry()));
            }
            assert_eq!(cache.metrics.evictions, 0);
            assert!(cache.admit(key(0), entry()));
            assert!(cache.supply(key(limit), model.clone(), false));
            assert!(cache.admit(key(limit), entry()));
            assert_eq!(cache.metrics.evictions, 1);
            assert_eq!(cache.metrics.rows, limit);
            assert_eq!(cache.metrics.graphics, limit * graphics);
            assert_eq!(cache.metrics.prepared_bytes, limit * bytes);
            assert!(cache.prepared.contains_key(&key(0)));
            assert!(!cache.prepared.contains_key(&key(1)));
            let before = cache.metrics;
            assert!(!cache.admit(
                key(0),
                Prepared {
                    cost: Cost {
                        bytes: MAX_PREPARED_BYTES + 1,
                        graphics: 0
                    },
                    row: PreparedRow::default()
                }
            ));
            assert_eq!(cache.metrics.bytes, before.bytes);
            assert_eq!(cache.metrics.evictions, before.evictions);
        }
    }

    #[test]
    fn byte_ceiling_never_displaces_or_overwrites_pending_work() {
        let model = Arc::new(sample_timeline_rows().remove(0));
        let cost = source_bytes(&key(0), &model);
        let mut cache = Cache::new(cost * 2);
        assert!(cache.supply(key(0), model.clone(), true));
        assert!(cache.supply(key(1), model.clone(), false));
        assert!(cache.supply(key(2), model.clone(), true));
        assert!(!cache.sources.contains_key(&key(1)));
        assert!(!cache.supply(key(3), model.clone(), false));
        assert!(!cache.supply(key(0), model.clone(), false));
        assert!(cache.sources[&key(0)].unsynced);
        assert_eq!(cache.metrics.bytes, cost * 2);
        assert_eq!(cache.metrics.evictions, 1);
        assert_eq!(
            [
                Platform::Desktop.bytes(),
                Platform::Web.bytes(),
                Platform::Android.bytes()
            ],
            [256 * MIB, 128 * MIB, 64 * MIB]
        );
    }

    #[cfg(not(target_family = "wasm"))]
    #[test]
    fn scrolling_back_rehydrates_evicted_rows_without_loading_cold_history() {
        let mut p = TimelineProjector::new(Platform::Android).unwrap();
        let model = Arc::new(sample_timeline_rows().remove(0));
        let rows: Vec<_> = (0..100).map(|i| Skeleton::Row(key(i))).collect();
        p.set_source_lookup(move |_| Some(model.clone()));
        p.project(&rows, 0..1);
        assert_eq!(p.cache.sources.len(), 1 + OVERSCAN);
        let old = p.results.recv_blocking().unwrap();
        p.cache.forget_source(&key(0));
        p.project(&rows, 0..1);
        assert!(p.apply(old).is_none());
        let active = p.active_generation.load(Ordering::Acquire);
        loop {
            let result = p.results.recv_blocking().unwrap();
            if result.generation == active {
                assert_eq!(p.apply(result), Some(0));
                break;
            }
        }
        assert!(p.prepared(&key(0)).is_some());
        assert!(!p.cache.sources.contains_key(&key(99)));
    }

    #[cfg(not(target_family = "wasm"))]
    #[test]
    fn viewport_before_eight_neighbors_and_stale_generation_cannot_land() {
        let mut p = TimelineProjector::new(Platform::Desktop).unwrap();
        let model = Arc::new(sample_timeline_rows().remove(0));
        let rows: Vec<_> = (0..35)
            .map(|i| {
                assert!(p.supply(key(i), &model, false));
                Skeleton::Row(key(i))
            })
            .collect();
        p.project(&rows, 10..13);
        let stale = p.results.recv_blocking().unwrap();
        assert_eq!(stale.job.index, 10);
        p.project(&rows, 20..23);
        assert_eq!(p.apply(stale), None);
        assert!(p.prepared(&key(10)).is_none());
        let mut order = vec![];
        while order.len() < 19 {
            let update = p.results.recv_blocking().unwrap();
            if let Some(ix) = p.apply(update) {
                order.push(ix);
            }
        }
        assert_eq!(&order[..3], &[20, 21, 22]);
        order.sort_unstable();
        assert_eq!(order, (12..31).collect::<Vec<_>>());
    }

    #[cfg(not(target_family = "wasm"))]
    #[test]
    fn worker_prepares_highlights_diff_and_vector_graphics() {
        let mut p = TimelineProjector::new(Platform::Desktop).unwrap();
        let mut row = sample_timeline_rows().remove(1);
        row.blocks.push(TimelineBlock::MarkdownText {
            text: "```diff\n-old\n+new\n```".into(),
        });
        assert!(p.supply(key(0), &Arc::new(row), false));
        p.project(&[Skeleton::Row(key(0))], 0..1);
        let update = p.results.recv_blocking().unwrap();
        assert_eq!(p.apply(update), Some(0));
        let prepared = p.prepared(&key(0)).unwrap();
        assert_eq!(p.metrics().graphics, 2);
        assert!(prepared.blocks.iter().any(|b| matches!(b, Block::Text { text, spans } if text.starts_with("pub trait") && spans.len() > 5)));
        assert!(prepared.blocks.iter().any(|b| matches!(b, Block::Text { text, spans } if text.starts_with("-old") && spans[0].rgb != spans[1].rgb)));
    }
}
