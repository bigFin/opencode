//! Read-only import above the conversation, separate from native transcript selection and actions.

use rune::{El, LocalTime, ScrollSpec, Tx, col, icon, row, text};
use rune_theme_opencode::icons as ic;
use session_view::focus::FocusExt;

use crate::App;
use crate::palette::Pal;
use crate::session::external_history::{self as history, Action, Disclosure, EXTERNAL_HISTORY, Mode};
use crate::view::{UI_MED, UI_SMALL};

pub(super) fn strip(s: &App, p: &Pal, id: &str) -> Option<El> {
    let (bound, identity) = history::view(s, id)?;
    let version = s.kernel.slots.version(&EXTERNAL_HISTORY);
    let expanded = bound.disclosure == Disclosure::Expanded;
    let busy = bound.mode.busy();
    let button = |key: &'static str, label: &'static str, action: Action| {
        let disabled = action != Action::Toggle && (busy || !s.can_write());
        let mut control = row()
            .key(key)
            .role("button")
            .label(label)
            .disabled(disabled)
            .focusable(!disabled)
            .center_y()
            .gap(4.0)
            .h(26.0)
            .px(6.0)
            .radius(5.0)
            .focus_inset(p)
            .preserve_focus_on_press(true);
        if action == Action::Toggle {
            let turn = if expanded { 0.0 } else { -std::f32::consts::FRAC_PI_2 };
            control = control
                .expanded(expanded)
                .child(icon(&ic::CHEVRON_DOWN, 14.0).color(p.icon_muted).icon_rotation(turn).mirror_in_rtl());
        }
        if !disabled {
            control = control
                .hover(p.hover)
                .press(p.pressed)
                .on_press(move |s: &mut App, tx: &mut Tx| history::press(s, action, version, tx));
        }
        let font = if action == Action::Toggle { UI_MED } else { UI_SMALL };
        control.child(text(label).font(font).color(if disabled { p.faint } else { p.text }))
    };
    let preview = &bound.preview;
    let status = match preview.synced_at {
        Some(t) if (0.0..=253402300799999.0).contains(&t) => {
            format!("Synced {}", session_view::turn_errors::date_time(LocalTime::at(t as i64)))
        }
        _ if !preview.entries.is_empty() => "Cached".into(),
        _ => "Not synced".into(),
    };
    let backend = identity.map_or("ACP", |v| v.backend.as_ref());
    let mut info = row().center_y().gap(6.0).shrink().min_w(0.0).child(
        text(backend.to_owned()).font(UI_SMALL).color(p.text).px(6.0).py(3.0).radius(5.0).fill(p.layer1).truncate().max_w(136.0),
    );
    if let Some(identity) = identity {
        let external_id = identity.external_id.to_string();
        info = info.child(text(external_id.clone()).font(UI_SMALL).color(p.muted).truncate().shrink().min_w(0.0).help(external_id));
    }
    let sync = if matches!(bound.mode, Mode::Syncing(_)) { "Syncing…" } else { "Sync history" };
    let fork = if matches!(bound.mode, Mode::Forking(_)) { "Forking…" } else { "Fork in harness" };
    let unbind = if matches!(bound.mode, Mode::Unbinding(_)) { "Unbinding…" } else { "Unbind" };
    let bar = row()
        .w_full()
        .center_y()
        .flex_wrap()
        .gap(6.0)
        .child(button("external-history-toggle", "External history", Action::Toggle))
        .child(info)
        .child(text(status).font(UI_SMALL).color(p.muted))
        .child(
            row()
                .center_y()
                .flex_wrap()
                .gap(4.0)
                .child(button("external-history-sync", sync, Action::Sync))
                .child(button("external-history-fork", fork, Action::Fork))
                .child(
                    button("external-history-unbind", unbind, Action::Unbind)
                        .help("Detach locally without deleting the external session."),
                ),
        );
    let mut strip =
        col().key("external-history").w_full().px(12.0).py(5.0).gap(5.0).border_sides([0.0, 0.0, 1.0, 0.0], p.border).child(bar);
    if preview.supported == Some(false) {
        strip = strip.child(text("Passive history sync unavailable for this harness").font(UI_SMALL).color(p.muted).wrap());
    }
    if let Mode::Failed(message) = &bound.mode {
        strip = strip.child(text(message.as_ref()).key("external-history-error").font(UI_SMALL).color(p.danger).wrap());
    }
    if expanded {
        let caption =
            if preview.clipped { "Imported history · Read-only · Truncated preview" } else { "Imported history · Read-only" };
        let mut list = col()
            .key(format!("external-history-preview-{id}"))
            .w_full()
            .max_h(180.0)
            .min_h(0.0)
            .shrink()
            .scroll(ScrollSpec { stick_bottom: false })
            .gap(7.0)
            .px(6.0)
            .py(4.0)
            .child(text(caption).font(UI_SMALL).color(p.muted).wrap());
        if preview.entries.is_empty() {
            list = list.child(text("No imported entries.").font(UI_SMALL).color(p.muted));
        }
        for entry in &preview.entries {
            list = list.child(
                col()
                    .w_full()
                    .gap(2.0)
                    .child(text(entry.role).font(UI_MED).color(p.muted))
                    .child(text(entry.text.to_string()).font(UI_SMALL).color(p.text).wrap().dir(rune::Direction::Auto)),
            );
        }
        strip = strip.child(list);
    }
    Some(strip)
}
