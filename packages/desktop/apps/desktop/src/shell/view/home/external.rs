//! Native All-sessions (`Route::Home`) external ACP filter bar, inline attach-by-ID control,
//! and unified day-grouped external session rows.

use std::collections::HashMap;

use rune::{El, Key, KeyEvent, Tx, col, icon, row, text};
use session_view::focus::FocusExt;

use super::row::{ROW_GAP, avatar};
use super::{HOME, HOME_MED, opens_in_background};
use crate::App;
use crate::external_sessions::{EXTERNAL_SESSIONS, EntryKey, ExternalEntry, SELECT_ATTACH_PROJECT, Scope, State, short_tail};
use crate::palette::Pal;
use crate::view::{UI_MED, UI_SMALL};
use rune_theme_opencode::icons as ic;

const BAR_KEY: &str = "home-external-wrap";
const COMPACT_BAR_H: f32 = 38.0;

pub(super) fn bar_height(s: &App) -> f32 {
    if !matches!(*s.source, crate::Source::Live { .. }) || !s.kernel.slots.untracked(&EXTERNAL_SESSIONS).enabled {
        0.0
    } else {
        // Only the compact harness/action toolbar lives in the sticky header; Attach and status
        // notices flow above the list so they never bloat sticky scroll space.
        rune::memo::layout_with(BAR_KEY, |r| r[3]).unwrap_or(COMPACT_BAR_H)
    }
}

fn chip(p: &Pal, key: impl Into<String>, label: impl Into<String>, active: bool, disabled: bool) -> El {
    let label_str: String = label.into();
    let mut r = row()
        .key(key.into())
        .role("button")
        .label(label_str.clone())
        .h(24.0)
        .px(8.0)
        .gap(5.0)
        .center_y()
        .radius(5.0)
        .focus_inset(p)
        .preserve_focus_on_press(true);
    if active {
        r = r.fill(p.layer2);
    }
    if !disabled {
        r = r.hover(if active { p.layer2 } else { p.hover }).press(p.pressed);
    }
    let ink = if disabled {
        p.faint
    } else if active {
        p.text
    } else {
        p.muted
    };
    r.child(text(label_str).font(if active { UI_MED } else { UI_SMALL }).color(ink))
}

/// Quiet toggle tucked into the trailing edge of Home's search bar so Home stays completely
/// stock-height and uncluttered when External sessions is off.
pub(super) fn search_toggle(s: &App, p: &Pal, scope: Option<&Scope>) -> Option<El> {
    if !matches!(*s.source, crate::Source::Live { .. }) {
        return None;
    }
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    let data = scope.and_then(|scope| ext.state_for(scope)).and_then(State::data);
    let mut toggle = row()
        .key("home-external-toggle")
        .role("button")
        .label("External sessions")
        .h(24.0)
        .px(7.0)
        .gap(5.0)
        .center_y()
        .radius(4.0)
        .focus_inset(p)
        .preserve_focus_on_press(true)
        .hover(if ext.enabled { p.pressed } else { p.hover })
        .press(p.pressed)
        .on_press(|s: &mut App, tx: &mut Tx| s.toggle_external_sessions(tx))
        .child(icon(&ic::CONSOLE, 13.0).color(if ext.enabled { p.text } else { p.icon_muted }))
        .child(text("External").font(if ext.enabled { UI_MED } else { UI_SMALL }).color(if ext.enabled { p.text } else { p.muted }));
    if ext.enabled {
        toggle = toggle.fill(p.pressed);
        if let Some(data) = data.filter(|data| data.count() != 0) {
            toggle = toggle.child(text(data.count().to_string()).font(UI_SMALL).color(p.faint));
        }
    }
    Some(toggle)
}

/// Compact sticky toolbar shown below the search bar only while External sessions is enabled:
/// harness filter tabs on the left, quiet Refresh / Attach ID actions on the right.
pub(super) fn filter_bar(s: &App, p: &Pal, scope: Option<&Scope>) -> Option<El> {
    if !matches!(*s.source, crate::Source::Live { .. }) {
        return None;
    }
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    if !ext.enabled {
        return None;
    }
    let scope = scope?;
    let state = ext.state_for(scope);
    let data = state.and_then(State::data);
    let backends = data.map(|data| data.backends.as_slice()).unwrap_or_default();
    let opening = state.and_then(State::opening).is_some();
    let loading = !matches!(state, Some(State::Ready { .. } | State::Unsupported { .. } | State::Failed { .. }));
    let ready = matches!(state, Some(State::Ready { .. }));

    let mut left = row().key("home-external-filters").flex_wrap().gap(4.0).center_y();
    if !backends.is_empty() {
        let all_active = ext.backend_filter.is_none();
        let all_scope = scope.clone();
        left = left.child(
            chip(p, "home-external-backend-all", "All", all_active, false)
                .on_press(move |s: &mut App, tx: &mut Tx| s.set_external_backend_filter(&all_scope, None, tx)),
        );
        for backend in backends {
            let scope = scope.clone();
            let id = backend.id.clone();
            let active = ext.backend_filter.as_deref() == Some(backend.id.as_str());
            left = left.child(
                chip(p, format!("home-external-backend-{}", backend.id), backend.name.clone(), active, false)
                    .on_press(move |s: &mut App, tx: &mut Tx| s.set_external_backend_filter(&scope, Some(id.clone()), tx)),
            );
        }
    } else if loading {
        left = left.child(text("Loading external sessions…").key("home-external-status").font(UI_SMALL).color(p.muted).px(4.0));
    }

    let mut right = row().key("home-external-actions").gap(4.0).center_y();
    let busy = loading || opening || data.is_some_and(|data| data.discovering());
    let mut refresh = chip(p, "home-external-refresh", "Refresh", false, busy);
    if !busy {
        let scope = scope.clone();
        refresh = refresh.on_press(move |s: &mut App, tx: &mut Tx| s.reload_external_sessions(&scope, tx));
    }
    right = right.child(refresh);

    if !backends.is_empty() {
        let scope = scope.clone();
        let mut attach = chip(p, "home-external-attach-toggle", "Attach ID", ext.attach_backend.is_some(), !ready || opening);
        if ready && !opening {
            attach = attach.on_press(move |s: &mut App, tx: &mut Tx| s.toggle_external_attach(&scope, tx));
        }
        right = right.child(attach);
    }

    let bar = row().key("home-external-bar").w_full().flex_wrap().justify_between().gap(8.0).center_y().child(left).child(right);
    Some(col().key(BAR_KEY).w_full().pt(10.0).pb(4.0).child(bar))
}

/// Non-sticky Attach-by-ID panel and status/error notices rendered above the session list
/// so expanding Attach never crowds the sticky search header.
pub(super) fn below_header(s: &App, p: &Pal, scope: Option<&Scope>) -> Option<El> {
    if !matches!(*s.source, crate::Source::Live { .. }) {
        return None;
    }
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    if !ext.enabled {
        return None;
    }
    let scope = scope?;
    let state = ext.state_for(scope);
    let data = state.and_then(State::data);
    let backends = data.map(|data| data.backends.as_slice()).unwrap_or_default();
    let opening = state.and_then(State::opening).is_some();
    let ready = matches!(state, Some(State::Ready { .. }));

    let mut items: Vec<El> = Vec::new();

    if data.is_some() && ext.attach_backend.is_some() && !backends.is_empty() {
        let mut attach_col = col().key("home-external-attach-box").w_full().padding(10.0).gap(8.0).radius(8.0).fill(p.layer1);

        if backends.len() > 1 {
            let mut picker = row().key("home-external-attach-backends").w_full().flex_wrap().gap(6.0).center_y();
            picker = picker.child(text("Harness:").font(UI_SMALL).color(p.muted));
            for backend in backends {
                let scope = scope.clone();
                let id = backend.id.clone();
                let selected = ext.attach_backend.as_deref() == Some(backend.id.as_str());
                let mut choice = chip(
                    p,
                    format!("home-external-attach-backend-{}", backend.id),
                    backend.name.clone(),
                    selected,
                    !ready || opening,
                );
                if ready && !opening {
                    choice = choice.on_press(move |s: &mut App, tx: &mut Tx| s.set_external_attach_backend(&scope, id.clone(), tx));
                }
                picker = picker.child(choice);
            }
            attach_col = attach_col.child(picker);
        }

        let needs_project = scope.attach_needs_project();
        let can_submit = ready && !needs_project && ext.attach_id().is_some() && !opening && s.can_write();
        let keyboard_scope = scope.clone();
        let input_row = row()
            .key("home-external-attach-row")
            .w_full()
            .gap(8.0)
            .center_y()
            .child(
                row()
                    .key("home-external-attach-field")
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .h(32.0)
                    .px(10.0)
                    .center_y()
                    .radius(6.0)
                    .fill(p.search_bg)
                    .child(
                        session_view::style::field(&ext.attach_input, HOME)
                            .key("home-external-attach-input")
                            .label("Paste external session ID")
                            .single_line()
                            .grow(1.0)
                            .shrink()
                            .h(24.0)
                            .color(p.text)
                            .placeholder("Paste external session ID…", p.faint)
                            .caret(p.text, p.selection)
                            .selection_style(p.field_selection)
                            .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&EXTERNAL_SESSIONS).attach_input)
                            .on_input_change(|s: &mut App, tx: &mut Tx| {
                                s.kernel.slots.get_mut(&EXTERNAL_SESSIONS).attach_edited();
                                tx.instant();
                            })
                            .on_input_key(move |s: &mut App, ev, tx| {
                                if plain_enter(ev) && !s.kernel.slots.get(&EXTERNAL_SESSIONS).attach_input.is_composing() {
                                    s.submit_external_attach(&keyboard_scope, tx);
                                    return true;
                                }
                                false
                            }),
                    ),
            )
            .child({
                let label = if opening { "Opening…" } else { "Open session" };
                let mut btn = chip(p, "home-external-attach-open", label, can_submit, !can_submit);
                if can_submit {
                    let scope = scope.clone();
                    btn = btn.on_press(move |s: &mut App, tx: &mut Tx| s.submit_external_attach(&scope, tx));
                }
                btn
            });

        attach_col = attach_col.child(input_row).child(
            text(if needs_project {
                SELECT_ATTACH_PROJECT
            } else {
                "Attaches without sending a prompt. Project matching depends on the harness."
            })
            .font(UI_SMALL)
            .color(if needs_project { p.danger } else { p.faint })
            .wrap(),
        );
        items.push(attach_col);
    }

    if let Some(err) =
        data.and_then(|data| data.open_error.as_deref().filter(|err| *err != SELECT_ATTACH_PROJECT).or(data.partial_error.as_deref()))
    {
        items.push(text(err.to_owned()).key("home-external-error").font(UI_SMALL).color(p.danger).wrap().px(4.0));
    }

    match state {
        None | Some(State::Loading { .. }) => {
            if !backends.is_empty() {
                items.push(text("Loading external sessions…").key("home-external-status").font(UI_SMALL).color(p.muted).px(4.0));
            }
        }
        Some(State::Unsupported { .. }) => {
            items.push(
                text("This OpenCode server does not support external ACP session listing.")
                    .key("home-external-status")
                    .font(UI_SMALL)
                    .color(p.danger)
                    .wrap()
                    .px(4.0),
            );
        }
        Some(State::Failed { message, .. }) => {
            items.push(text(message.clone()).key("home-external-status").font(UI_SMALL).color(p.danger).wrap().px(4.0));
        }
        Some(State::Ready { data, .. }) => {
            if data.discovering() {
                items.push(text("Loading more harnesses…").key("home-external-status").font(UI_SMALL).color(p.muted).px(4.0));
            }
            if !s.can_write() {
                items.push(
                    text("Server is read-only: you can browse external sessions, but opening is disabled.")
                        .key("home-external-readonly")
                        .font(UI_SMALL)
                        .color(p.muted)
                        .wrap()
                        .px(4.0),
                );
            } else if backends.is_empty() {
                items.push(
                    text("No ACP harnesses are enabled on this server.")
                        .key("home-external-status")
                        .font(UI_SMALL)
                        .color(p.muted)
                        .px(4.0),
                );
            } else if !data.unlistable_backends.is_empty() {
                let names: Vec<&str> = data.unlistable_backends.iter().map(|b| b.name.as_str()).collect();
                items.push(
                    text(format!("{} does not advertise session listing — use Attach ID.", names.join(", ")))
                        .key("home-external-unlistable")
                        .font(UI_SMALL)
                        .color(p.faint)
                        .wrap()
                        .px(4.0),
                );
            }
        }
        Some(State::Disabled) => {}
    }

    if items.is_empty() {
        return None;
    }
    Some(col().key("home-external-below").w_full().pb(8.0).gap(6.0).children(items))
}

pub(super) fn plain_enter(ev: &KeyEvent) -> bool {
    let m = ev.mods;
    ev.key == Key::Enter && !m.shift && !m.alt && !m.cmd && !m.ctrl
}

pub(super) fn backend_filter<'a>(s: &'a App, scope: Option<&Scope>) -> Option<&'a str> {
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    ext.state_for(scope?).and_then(State::data)?;
    ext.backend_filter.as_deref()
}

/// Returns filtered external sessions bucketed into the same 3 day groups as Home's native list
/// (`0 = Today`, `1 = Yesterday`, `2 = Earlier`), plus `has_more`.
pub(super) fn bucketed_entries<'a>(s: &'a App, scope: Option<&Scope>) -> ([Vec<&'a ExternalEntry>; 3], bool) {
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    let Some(data) = scope.and_then(|scope| ext.state_for(scope)).and_then(State::data) else {
        return (Default::default(), false);
    };
    let query = s.search.text.trim();
    let backend = ext.backend_filter.as_deref();
    let filtered = data.filtered_entries(query, backend);
    let now_ms = s.now_minute_ms();
    let day = |ms: i64| crate::shell::navigation::view_model::dates::local_day_cached(ms, now_ms);
    let (today, yesterday) = (day(now_ms), day(now_ms.saturating_sub(86_400_000)));
    let mut buckets: [Vec<&ExternalEntry>; 3] = Default::default();
    for entry in filtered {
        let bucket = match entry.session.updated_ms {
            Some(ms) => match day(ms) {
                d if d == today => 0,
                d if d == yesterday => 1,
                _ => 2,
            },
            None => 2,
        };
        buckets[bucket].push(entry);
    }
    (buckets, data.has_more(backend))
}

/// Renders one external harness session row and reports its key when focusable.
#[allow(clippy::too_many_arguments)]
fn external_row(
    s: &App,
    p: &Pal,
    scope: &Scope,
    entry: &ExternalEntry,
    label: &str,
    show_project: bool,
    stacked: bool,
    note_stop: &mut impl FnMut(String),
) -> El {
    let state = s.kernel.slots.get(&EXTERNAL_SESSIONS).state_for(scope);
    let key = entry.key();
    let opening = state.and_then(State::opening).is_some_and(|open| open.key == key);
    let project = s.project_at(entry.display_directory());
    let folder = opencode_kit::path::basename(entry.display_directory());
    let proj_name = project.map(|p| p.name.as_str()).filter(|n| !n.is_empty()).unwrap_or(if folder.is_empty() {
        entry.display_directory()
    } else {
        folder
    });
    let avatar = avatar(s, p, project, proj_name, false, false);
    let (title_font, project_font) = if stacked { (HOME_MED.lh(16.0), HOME.lh(16.0)) } else { (HOME_MED, HOME) };
    let title_el = text(label.to_owned()).font(title_font).color(p.text).truncate().shrink().min_w(0.0).dir(rune::Direction::Auto);
    let project_el = show_project.then(|| {
        text(proj_name.to_owned())
            .key("ext-project")
            .font(project_font)
            .color(p.muted)
            .truncate()
            .shrink()
            .min_w(0.0)
            .dir(rune::Direction::Auto)
    });

    let labels = if stacked && show_project {
        col().key("labels").grow(1.0).shrink().min_w(0.0).self_start().mt(8.0).child(title_el).children(project_el)
    } else {
        let mut r = row().key("labels").grow(1.0).shrink().min_w(0.0).gap(ROW_GAP).center_y().child(title_el);
        if let Some(proj) = project_el {
            r = r.child(proj);
        }
        r
    };

    let badge_text = if opening { "Opening…".to_owned() } else { entry.backend_name.clone() };
    let tail = short_tail(&entry.session.session_id, 8);
    let badge = row()
        .key("ext-badge")
        .gap(6.0)
        .center_y()
        .child(
            row()
                .key("ext-harness-pill")
                .h(20.0)
                .px(6.0)
                .center_y()
                .radius(4.0)
                .fill(p.layer1)
                .child(text(badge_text).font(UI_SMALL).color(p.muted)),
        )
        .child(text(tail).key("ext-id-tail").font(UI_SMALL).color(p.faint).dir(rune::Direction::Ltr));

    let a11y_label = format!("{} ({})", label, entry.backend_name);

    let enabled = s.can_write() && matches!(state, Some(State::Ready { open: None, .. }));
    if enabled {
        note_stop(key.clone());
    }
    let mut r = row()
        .key(key)
        .role("button")
        .focusable(enabled)
        .label(a11y_label)
        .w_full()
        .h(if stacked && show_project { 48.0 } else { 36.0 })
        .px(12.0)
        .gap(ROW_GAP)
        .center_y()
        .radius(6.0)
        .focus_inset(p);
    if enabled {
        let scope = scope.clone();
        let entry = entry.clone();
        r = r.hover(p.hover).press(p.pressed).preserve_focus_on_press(true).pointer_buttons([rune::PointerButton::Middle]).on_press(
            move |s: &mut App, tx: &mut Tx| {
                s.open_external_entry(&scope, &entry, opens_in_background(tx), tx);
            },
        );
    }
    r.child(avatar).child(labels).child(badge)
}

/// The ordering shared by the day list and Search Enter. Ties stay native-first.
pub(super) fn external_precedes(s: &App, external: &ExternalEntry, native: &opencode_kit::model::SessionInfo) -> bool {
    external.session.updated_ms.is_some_and(|ms| ms > s.recent_page.active_ms(native))
}

/// Interleave external harness sessions without moving native rows relative to each other.
#[allow(clippy::too_many_arguments)]
pub(super) fn append_day_rows<'a>(
    s: &App,
    p: &Pal,
    mut list: El,
    native_rows: &[&'a opencode_kit::model::SessionInfo],
    external_rows: &[&'a ExternalEntry],
    ext_labels: &HashMap<EntryKey<'a>, String>,
    scope: Option<&Scope>,
    show_project: bool,
    stacked: bool,
    row_of: &mut impl FnMut(&opencode_kit::model::SessionInfo, f32) -> El,
    note_stop: &mut impl FnMut(String),
) -> El {
    let Some(scope) = scope.filter(|_| !external_rows.is_empty()) else {
        return list.children(native_rows.iter().map(|ses| {
            note_stop(format!("r-{}", ses.id));
            row_of(ses, 1.0)
        }));
    };
    let render_external = |entry: &ExternalEntry, note_stop: &mut _| {
        let label = ext_labels.get(&entry.identity()).map_or(entry.session.session_id.as_str(), String::as_str);
        col()
            .key(format!("li-{}", entry.key()))
            .role("listitem")
            .w_full()
            .child(external_row(s, p, scope, entry, label, show_project, stacked, note_stop).mb(1.0))
    };
    let mut external = external_rows.iter().copied().peekable();
    for native in native_rows {
        while let Some(entry) = external.next_if(|entry| external_precedes(s, entry, native)) {
            list = list.child(render_external(entry, note_stop));
        }
        note_stop(format!("r-{}", native.id));
        list = list.child(row_of(native, 1.0));
    }
    list.children(external.map(|entry| render_external(entry, note_stop)))
}

/// Quiet pagination row at the bottom of the All-sessions list when more external pages exist.
pub(super) fn load_more_row(s: &App, p: &Pal, scope: &Scope) -> El {
    let state = s.kernel.slots.get(&EXTERNAL_SESSIONS).state_for(scope);
    let loading = !matches!(state, Some(State::Ready { load_more: None, .. }));
    let label = if loading {
        "Loading more external sessions…"
    } else if s.search.text.trim().is_empty() {
        "Load more external sessions"
    } else {
        "Load more external sessions to search older pages"
    };
    let mut r = row()
        .key("home-external-more")
        .role("button")
        .label(label)
        .w_full()
        .h(32.0)
        .px(12.0)
        .mt(8.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        // Home clears its query when a pointer press blurs the search field.
        .preserve_focus_on_press(true)
        .child(text(label).font(UI_SMALL).color(if loading { p.faint } else { p.muted }));
    if !loading {
        let scope = scope.clone();
        r = r.hover(p.hover).press(p.pressed).on_press(move |s: &mut App, tx: &mut Tx| s.load_more_external_sessions(&scope, tx));
    }
    r
}
