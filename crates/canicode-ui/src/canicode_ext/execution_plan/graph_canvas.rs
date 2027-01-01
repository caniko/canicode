use canicode_protocol::execution_plans::CompiledRunPlan;
use canicode_protocol::execution_runs::{ExecutionRun, PhaseRuntimeStatus};

use super::graph_layout::{GraphLayout, NodeStatus};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GraphCanvasEvent {
    SelectThread(String),
    SelectExternalGate(String),
    TogglePhaseCollapse(String),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Viewport {
    pub offset: [f32; 2],
    pub zoom: f32,
}

impl Default for Viewport {
    fn default() -> Self {
        Self {
            offset: [16., 16.],
            zoom: 1.,
        }
    }
}

impl Viewport {
    pub const MIN: f32 = 0.05;
    pub const MAX: f32 = 3.;

    pub fn project(self, [x, y]: [f32; 2]) -> [f32; 2] {
        [
            self.offset[0] + x * self.zoom,
            self.offset[1] + y * self.zoom,
        ]
    }

    pub fn world(self, [x, y]: [f32; 2]) -> [f32; 2] {
        [
            (x - self.offset[0]) / self.zoom,
            (y - self.offset[1]) / self.zoom,
        ]
    }

    pub fn pan(&mut self, [dx, dy]: [f32; 2]) {
        self.offset[0] += dx;
        self.offset[1] += dy;
    }

    pub fn zoom_at(&mut self, factor: f32, anchor: [f32; 2]) {
        let [x, y] = self.world(anchor);
        self.zoom = (self.zoom * factor).clamp(Self::MIN, Self::MAX);
        self.offset = [anchor[0] - x * self.zoom, anchor[1] - y * self.zoom];
    }

    pub fn fit(&mut self, [w, h]: [f32; 2], [width, height]: [f32; 2]) {
        if w <= 0. || h <= 0. || width <= 0. || height <= 0. {
            return;
        }
        self.zoom = ((w - 32.) / width)
            .min((h - 32.) / height)
            .clamp(Self::MIN, Self::MAX);
        self.offset = [(w - width * self.zoom) / 2., (h - height * self.zoom) / 2.];
    }
}

pub struct ExecutionGraphCanvas {
    pub layout: GraphLayout,
    pub viewport: Viewport,
    pub highlight_critical: bool,
    drag: Option<([f32; 2], bool)>,
    #[cfg(feature = "gpui")]
    bounds: std::cell::Cell<gpui::Bounds<gpui::Pixels>>,
}

impl ExecutionGraphCanvas {
    pub fn new(plan: &CompiledRunPlan, run: Option<&ExecutionRun>) -> Self {
        let mut layout = GraphLayout::new(plan);
        layout.update(run);
        Self {
            layout,
            viewport: Viewport::default(),
            highlight_critical: false,
            drag: None,
            #[cfg(feature = "gpui")]
            bounds: Default::default(),
        }
    }

    /// Pass `store.get(id).and_then(|state| state.run.as_ref())` after snapshots and deltas.
    pub fn update_run(&mut self, run: Option<&ExecutionRun>) {
        self.layout.update(run);
    }

    pub fn pointer_down(&mut self, local: [f32; 2]) {
        self.drag = Some((local, false));
    }

    pub fn pointer_move(&mut self, local: [f32; 2]) -> bool {
        let Some((last, moved)) = &mut self.drag else {
            return false;
        };
        let delta = [local[0] - last[0], local[1] - last[1]];
        if !*moved && delta[0].abs().max(delta[1].abs()) < 4. {
            return false;
        }
        self.viewport.pan(delta);
        *last = local;
        *moved = true;
        true
    }

    pub fn pointer_up(&mut self, local: [f32; 2]) -> Option<GraphCanvasEvent> {
        let (start, moved) = self.drag.take()?;
        if moved {
            return None;
        }
        let start = self.viewport.world(start);
        let end = self.viewport.world(local);
        for lane in &self.layout.lanes {
            if lane.status == PhaseRuntimeStatus::Approved
                && lane.header().contains(start)
                && lane.header().contains(end)
            {
                let id = lane.id.clone();
                self.layout.toggle(&id);
                return Some(GraphCanvasEvent::TogglePhaseCollapse(id));
            }
        }
        let node = self.layout.nodes.iter().find(|n| {
            self.layout.visible(n) && n.bounds.contains(start) && n.bounds.contains(end)
        })?;
        Some(match node.status {
            NodeStatus::Gate(_) => GraphCanvasEvent::SelectExternalGate(node.id.clone()),
            _ => GraphCanvasEvent::SelectThread(node.id.clone()),
        })
    }
}

#[cfg(feature = "gpui")]
mod view {
    use super::super::graph_layout::{Lane, Node, Rect};
    use super::*;
    use canicode_protocol::execution_runs::ExternalGateStatus;
    use gpui::{
        Context, Div, EventEmitter, MouseButton, PathBuilder, Pixels, Point, Window, canvas, div,
        point, prelude::*, px, rgb,
    };

    const TEXT: u32 = 0xe3e9f2;
    const MUTED: u32 = 0xa2b0c5;
    const GREEN: u32 = 0x66e4b0;
    const BLUE: u32 = 0x79c6ff;
    const RED: u32 = 0xff8087;
    const AMBER: u32 = 0xffc46b;
    const LILAC: u32 = 0xc3a3ff;
    const CRITICAL: u32 = 0xffde68;

    impl EventEmitter<GraphCanvasEvent> for ExecutionGraphCanvas {}

    fn place(view: Viewport, rect: Rect) -> Div {
        let [x, y] = view.project([rect.x, rect.y]);
        div()
            .absolute()
            .left(px(x))
            .top(px(y))
            .w(px(rect.width * view.zoom))
            .h(px(rect.height * view.zoom))
            .overflow_hidden()
            .text_size(px(13. * view.zoom))
            .line_height(px(18. * view.zoom))
    }

    fn header(view: Viewport, lane: &Lane) -> Div {
        use PhaseRuntimeStatus::*;
        let (badge, color) = match lane.status {
            Halted => ("HALTED", RED),
            HaltedUnconfirmedStop => ("HALTED · STOP UNCONFIRMED", RED),
            _ if lane.blocked => ("BARRIER BLOCKED", AMBER),
            Pending => ("PENDING", MUTED),
            Active => ("ACTIVE", BLUE),
            Approved if lane.collapsed => ("APPROVED · EXPAND", GREEN),
            Approved => ("APPROVED · COLLAPSE", GREEN),
        };
        let z = view.zoom;
        let mut row = place(view, lane.header())
            .flex()
            .items_center()
            .gap(px(16. * z))
            .px(px(14. * z))
            .bg(rgb(if color == RED {
                0x52242e
            } else if lane.blocked {
                0x392f21
            } else {
                0x243043
            }))
            .child(div().flex_1().truncate().child(lane.label.clone()))
            .child(
                div()
                    .flex_none()
                    .text_color(rgb(MUTED))
                    .child(lane.counter.clone()),
            )
            .child(
                div()
                    .flex_none()
                    .rounded_sm()
                    .px(px(7. * z))
                    .py(px(3. * z))
                    .bg(rgb(0x121a27))
                    .text_color(rgb(color))
                    .child(badge),
            );
        if lane.status == Approved {
            row = row.cursor_pointer();
        }
        row
    }

    fn card(view: Viewport, node: &Node, critical: bool) -> Div {
        use NodeStatus::*;
        let (badge, color) = match node.status {
            Pending => ("PENDING", MUTED),
            Running => ("RUNNING", BLUE),
            Approved => ("APPROVED", GREEN),
            Failed => ("FAILED", RED),
            Interrupted => ("INTERRUPTED", AMBER),
            Blocked => ("BLOCKED", AMBER),
            GateBlocked => ("GATE BLOCKED", LILAC),
            BarrierBlocked => ("BARRIER BLOCKED", AMBER),
            Gate(ExternalGateStatus::Pending) => ("GATE · PENDING", LILAC),
            Gate(ExternalGateStatus::Satisfied) => ("GATE · SATISFIED", GREEN),
            Gate(ExternalGateStatus::Revoked) => ("GATE · REVOKED", RED),
        };
        let z = view.zoom;
        let background = match node.status {
            Failed => 0x50202c,
            Gate(_) => 0x302746,
            BarrierBlocked => 0x2d2925,
            _ => 0x1c2839,
        };
        place(view, node.bounds)
            .flex()
            .flex_col()
            .justify_center()
            .gap(px(5. * z))
            .px(px(10. * z))
            .rounded(px(7. * z))
            .bg(rgb(background))
            .cursor_pointer()
            .border(px(if critical || node.status == Failed {
                2.
            } else {
                1.
            }))
            .border_color(rgb(if critical && node.status != Failed {
                CRITICAL
            } else {
                color
            }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(5. * z))
                    .text_size(px(11. * z))
                    .child(div().flex_1().truncate().child(node.id.clone()))
                    .child(
                        div()
                            .flex_none()
                            .text_color(rgb(color))
                            .bg(rgb(0x101827))
                            .px(px(4. * z))
                            .rounded_sm()
                            .child(badge),
                    ),
            )
            .child(div().truncate().child(node.label.clone()))
    }

    impl ExecutionGraphCanvas {
        fn local(&self, p: Point<Pixels>) -> [f32; 2] {
            let p = p - self.bounds.get().origin;
            [p.x.into(), p.y.into()]
        }

        fn arrows(&self, origin: Point<Pixels>, window: &mut Window) {
            let screen = |p| {
                let [x, y] = self.viewport.project(p);
                origin + point(px(x), px(y))
            };
            for highlighted in [false, true] {
                if highlighted && !self.highlight_critical {
                    break;
                }
                for edge in &self.layout.edges {
                    if (self.highlight_critical && edge.critical) != highlighted {
                        continue;
                    }
                    let Some(points) = self.layout.route(edge) else {
                        continue;
                    };
                    let mut line = PathBuilder::stroke(px(if highlighted { 2.5 } else { 1.4 }));
                    line.move_to(screen(points[0]));
                    for p in &points[1..] {
                        line.line_to(screen(*p));
                    }
                    let [x, y] = points[5];
                    line.move_to(screen([x - 5., y - 7.]));
                    line.line_to(screen([x, y]));
                    line.line_to(screen([x + 5., y - 7.]));
                    let color = if highlighted {
                        CRITICAL
                    } else if matches!(self.layout.nodes[edge.from].status, NodeStatus::Gate(_)) {
                        LILAC
                    } else {
                        0x8496b0
                    };
                    if let Ok(path) = line.build() {
                        window.paint_path(path, rgb(color));
                    }
                }
            }
        }
    }

    impl Render for ExecutionGraphCanvas {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let view = self.viewport;
            let mut tools = div()
                .flex()
                .flex_none()
                .items_center()
                .gap(px(6.))
                .p(px(8.))
                .text_size(px(13.));
            for (id, label) in ["−", "+", "Fit", "Critical path"].into_iter().enumerate() {
                let active = id == 3 && self.highlight_critical;
                tools = tools.child(
                    div()
                        .id(label)
                        .px(px(10.))
                        .py(px(5.))
                        .rounded_md()
                        .cursor_pointer()
                        .bg(rgb(if active { 0x574622 } else { 0x253246 }))
                        .text_color(rgb(if active { CRITICAL } else { TEXT }))
                        .child(label)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let size = this.bounds.get().size;
                            let w = f32::from(size.width);
                            let h = f32::from(size.height);
                            match id {
                                0 | 1 => this
                                    .viewport
                                    .zoom_at(if id == 0 { 0.8 } else { 1.25 }, [w / 2., h / 2.]),
                                2 => this.viewport.fit([w, h], this.layout.size),
                                _ => this.highlight_critical = !this.highlight_critical,
                            }
                            cx.notify();
                        })),
                );
            }
            let entity = cx.entity();
            let surface = div()
                .relative()
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_hidden()
                .children(self.layout.lanes.iter().map(|lane| {
                    place(view, lane.bounds).bg(rgb(if lane.blocked { 0x201f20 } else { 0x151f2d }))
                }))
                .child(
                    canvas(
                        |_, _, _| (),
                        move |bounds, _, window, cx| {
                            let this = entity.read(cx);
                            this.bounds.set(bounds);
                            this.arrows(bounds.origin, window);
                        },
                    )
                    .absolute()
                    .size_full(),
                )
                .children(self.layout.lanes.iter().map(|lane| header(view, lane)))
                .children(
                    self.layout
                        .nodes
                        .iter()
                        .filter(|n| self.layout.visible(n))
                        .map(|n| card(view, n, self.highlight_critical && n.critical)),
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, event: &gpui::MouseDownEvent, _, cx| {
                        this.pointer_down(this.local(event.position));
                        cx.stop_propagation();
                    }),
                )
                .on_mouse_move(cx.listener(|this, event: &gpui::MouseMoveEvent, _, cx| {
                    if event.dragging() && this.pointer_move(this.local(event.position)) {
                        cx.notify();
                    }
                }))
                .on_mouse_up_out(
                    MouseButton::Left,
                    cx.listener(|this, _, _, _| this.drag = None),
                )
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(|this, event: &gpui::MouseUpEvent, _, cx| {
                        if let Some(action) = this.pointer_up(this.local(event.position)) {
                            cx.emit(action);
                            cx.notify();
                        }
                    }),
                )
                .on_scroll(cx.listener(|this, event: &gpui::ScrollEvent, _, cx| {
                    let delta = event.delta.pixel_delta(px(32.));
                    let dy = f32::from(delta.y);
                    if event.delta.precise() && !event.modifiers.control {
                        this.viewport.pan([delta.x.into(), dy]);
                    } else {
                        this.viewport
                            .zoom_at((dy * 0.004).exp(), this.local(event.position));
                    }
                    cx.stop_propagation();
                    cx.notify();
                }))
                .on_pinch(cx.listener(|this, event: &gpui::PinchEvent, _, cx| {
                    this.viewport
                        .zoom_at(1. + event.delta, this.local(event.position));
                    cx.stop_propagation();
                    cx.notify();
                }));
            div()
                .size_full()
                .flex()
                .flex_col()
                .bg(rgb(0x0e1621))
                .text_color(rgb(TEXT))
                .child(tools.child(format!("{:.0}%", view.zoom * 100.)))
                .child(surface)
        }
    }
}

#[cfg(test)]
#[path = "graph_canvas_tests.rs"]
mod tests;
