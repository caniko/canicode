use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeAppearance {
    Light,
    Dark,
}

/// View-independent color tokens matching `settings-themes.json` (renderer-agnostic hex colors).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeColors {
    pub canvas: String,
    pub chrome: String,
    pub toolbar: String,
    pub toolbar_foreground: String,
    pub toolbar_border: String,
    pub toolbar_control: String,
    pub toolbar_control_foreground: String,
    pub toolbar_control_hover: String,
    pub surface: String,
    pub surface_raised: String,
    pub surface_overlay: String,
    pub text: String,
    pub text_muted: String,
    pub border: String,
    pub input: String,
    pub focus: String,
    pub accent: String,
    pub accent_foreground: String,
    pub secondary: String,
    pub secondary_foreground: String,
    pub muted: String,
    pub muted_foreground: String,
    pub placeholder: String,
    pub secondary_label: String,
    pub icon_muted: String,
    pub error: String,
    pub error_foreground: String,
    pub error_surface: String,
    pub warning: String,
    pub warning_foreground: String,
    pub warning_surface: String,
    pub update: String,
    pub update_foreground: String,
    pub update_surface: String,
    pub accent_surface: String,
    pub accent_surface_foreground: String,
    pub message_surface: String,
    pub message_foreground: String,
    pub message_action: String,
    pub message_action_foreground: String,
    pub message_action_hover: String,
    pub code_background: String,
    pub code_foreground: String,
    pub search_match_background: String,
    pub search_match_foreground: String,
    pub search_match_active_background: String,
    pub search_match_active_foreground: String,
    pub sidebar: String,
    pub sidebar_foreground: String,
    pub sidebar_muted_foreground: String,
    pub sidebar_control_surface: String,
    pub sidebar_row_hover: String,
    pub sidebar_row_active: String,
    pub sidebar_row_selected: String,
    pub sidebar_border: String,
    pub terminal_background: String,
    pub terminal_foreground: String,
    pub terminal_cursor: String,
    pub terminal_selection: String,
    pub terminal_scrollbar: String,
    pub terminal_scrollbar_hover: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemePreset {
    pub id: String,
    pub label: String,
    pub appearance: ThemeAppearance,
    pub colors: ThemeColors,
}

/// Parses a JSON array of [`ThemePreset`] entries (matching `settings-themes.json`).
pub fn parse_theme_presets(json: &str) -> Result<Vec<ThemePreset>, serde_json::Error> {
    serde_json::from_str(json)
}

/// Built-in default dark and light view-independent theme tokens shared across clients.
pub fn default_dark_theme() -> ThemePreset {
    ThemePreset {
        id: "canicode-dark".to_owned(),
        label: "Canicode Dark".to_owned(),
        appearance: ThemeAppearance::Dark,
        colors: ThemeColors {
            canvas: "#0e1116".to_owned(),
            chrome: "#131820".to_owned(),
            toolbar: "#131820".to_owned(),
            toolbar_foreground: "#e6edf3".to_owned(),
            toolbar_border: "#263040".to_owned(),
            toolbar_control: "#1c2430".to_owned(),
            toolbar_control_foreground: "#e6edf3".to_owned(),
            toolbar_control_hover: "#253042".to_owned(),
            surface: "#151b23".to_owned(),
            surface_raised: "#1c232e".to_owned(),
            surface_overlay: "#212936".to_owned(),
            text: "#e6edf3".to_owned(),
            text_muted: "#8b98a9".to_owned(),
            border: "#263040".to_owned(),
            input: "#1a222d".to_owned(),
            focus: "#58a6ff".to_owned(),
            accent: "#2f81f7".to_owned(),
            accent_foreground: "#ffffff".to_owned(),
            secondary: "#212b38".to_owned(),
            secondary_foreground: "#d2dce6".to_owned(),
            muted: "#1a222d".to_owned(),
            muted_foreground: "#8b98a9".to_owned(),
            placeholder: "#6e7c8f".to_owned(),
            secondary_label: "#9fb0c4".to_owned(),
            icon_muted: "#7c8c9f".to_owned(),
            error: "#f85149".to_owned(),
            error_foreground: "#ffffff".to_owned(),
            error_surface: "#3a1b1d".to_owned(),
            warning: "#d29922".to_owned(),
            warning_foreground: "#11161d".to_owned(),
            warning_surface: "#332814".to_owned(),
            update: "#3fb950".to_owned(),
            update_foreground: "#0b140d".to_owned(),
            update_surface: "#16301d".to_owned(),
            accent_surface: "#182d4c".to_owned(),
            accent_surface_foreground: "#cde1ff".to_owned(),
            message_surface: "#18202b".to_owned(),
            message_foreground: "#e6edf3".to_owned(),
            message_action: "#243040".to_owned(),
            message_action_foreground: "#d2dce6".to_owned(),
            message_action_hover: "#2e3d52".to_owned(),
            code_background: "#0b0f14".to_owned(),
            code_foreground: "#dbe6f2".to_owned(),
            search_match_background: "#6b5416".to_owned(),
            search_match_foreground: "#fff4d1".to_owned(),
            search_match_active_background: "#d29922".to_owned(),
            search_match_active_foreground: "#11161d".to_owned(),
            sidebar: "#11161e".to_owned(),
            sidebar_foreground: "#d6e0ea".to_owned(),
            sidebar_muted_foreground: "#8494a7".to_owned(),
            sidebar_control_surface: "#1a222d".to_owned(),
            sidebar_row_hover: "#1a2330".to_owned(),
            sidebar_row_active: "#223045".to_owned(),
            sidebar_row_selected: "#1e3250".to_owned(),
            sidebar_border: "#232d3b".to_owned(),
            terminal_background: "#0a0d12".to_owned(),
            terminal_foreground: "#e2eaf3".to_owned(),
            terminal_cursor: "#58a6ff".to_owned(),
            terminal_selection: "#264f78".to_owned(),
            terminal_scrollbar: "#2c3747".to_owned(),
            terminal_scrollbar_hover: "#415066".to_owned(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gpui_settings_themes_json_without_gpui_dependency() {
        let raw = include_str!("../../canicode-gpui/assets/settings-themes.json");
        let presets = parse_theme_presets(raw).expect("parse settings-themes.json");
        assert!(presets.len() >= 5);
        assert!(presets.iter().all(|p| !p.id.is_empty() && p.colors.canvas.starts_with('#')));
        let default = default_dark_theme();
        assert_eq!(default.appearance, ThemeAppearance::Dark);
    }
}
