use canicode_protocol::environment::ScopedThreadRef;
use t3_client::row_models::SidebarRowModel;

pub const SIDEBAR_ROW_HEIGHT: f32 = 32.;

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub struct SidebarRowKey(pub ScopedThreadRef);
impl From<&SidebarRowModel> for SidebarRowKey {
    fn from(row: &SidebarRowModel) -> Self {
        Self(row.thread_ref.clone())
    }
}

impl SidebarRowKey {
    pub fn element_id(&self) -> String {
        let env = self.0.environment_id.as_str();
        format!("thread:{}:{env}{}", env.len(), self.0.thread_id)
    }
}

#[cfg(feature = "gpui")]
pub use native::{SidebarSlot, SidebarView};

#[cfg(feature = "gpui")]
mod native {
    use super::*;
    use gpui::{
        AnyElement, App, UniformListScrollHandle, Window, div, prelude::*, px, uniform_list,
    };
    use std::{rc::Rc, sync::Arc};

    /// Extension chrome is a sibling, never part of the list's height measurement.
    pub type SidebarSlot = Rc<dyn Fn(&mut Window, &mut App) -> AnyElement>;

    #[derive(Default)]
    pub struct SidebarView {
        scroll: UniformListScrollHandle,
        pub extension: Option<SidebarSlot>,
    }
    impl SidebarView {
        pub fn render(
            &self,
            rows: Arc<[Arc<SidebarRowModel>]>,
            header: impl IntoElement,
            footer: impl IntoElement,
            select: impl Fn(&SidebarRowKey, &mut Window, &mut App) + 'static,
            window: &mut Window,
            cx: &mut App,
        ) -> impl IntoElement {
            let select = Rc::new(select);
            let threads = uniform_list("sidebar-threads", rows.len(), move |range, _, _| {
                range
                    .map(|index| {
                        let row = &rows[index];
                        let key = SidebarRowKey::from(row.as_ref());
                        let select = select.clone();
                        div()
                            .id(key.element_id())
                            .h(px(SIDEBAR_ROW_HEIGHT))
                            .w_full()
                            .px_2()
                            .flex()
                            .items_center()
                            .overflow_hidden()
                            .cursor_pointer()
                            .on_click(move |_, window, cx| select(&key, window, cx))
                            .child(div().truncate().child(row.title.clone()))
                    })
                    .collect()
            })
            .track_scroll(&self.scroll)
            .flex_1()
            .min_h_0()
            .w_full();
            div()
                .size_full()
                .flex()
                .flex_col()
                .child(header)
                .children(self.extension.as_ref().map(|slot| slot(window, cx)))
                .child(threads)
                .child(footer)
        }
    }
}

#[cfg(test)]
mod projection_tests {
    use super::*;
    use canicode_protocol::primitives::{EnvironmentId, ThreadId};
    #[test]
    fn stable_ids_separate_remote_threads_with_ambiguous_delimiters() {
        let id = |env: &str, thread: &str| {
            SidebarRowKey(ScopedThreadRef {
                environment_id: EnvironmentId::new(env).unwrap(),
                thread_id: ThreadId::new(thread).unwrap(),
            })
            .element_id()
        };
        assert_ne!(id("a:b", "c"), id("a", "b:c"));
    }
}
