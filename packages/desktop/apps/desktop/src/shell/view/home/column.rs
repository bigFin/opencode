use super::*;

/// `HomeSessionsView`: the sticky search header, then the sessions grouped by day.
#[allow(clippy::too_many_arguments)]
pub(super) fn sessions_column(
    s: &App,
    p: &Pal,
    selected: Option<&model::Project>,
    tier: Tier,
    scoped: bool,
    width: f32,
    window_h: f32,
    sticky_top: f32,
    external_scope: Option<&crate::external_sessions::Scope>,
) -> El {
    let show_project = selected.is_none();
    let can_create = selected.is_some() || !s.used_projects().is_empty() || crate::start_location::no_project(s);
    let open = s.kernel.slots.get(&crate::restore::RESTORE).inbox.home_automations;
    let external_only_harness = external::backend_filter(s, external_scope).is_some();
    let groups = if external_only_harness { Vec::new() } else { s.home_groups(selected) };
    let nav_ids = std::rc::Rc::new(groups.iter().flat_map(|g| g.shown_ids(open).map(str::to_owned)).collect::<Vec<_>>());
    let nav_ids_ver = row::nav_ids_version(&nav_ids);
    let snap = list::HomeStatusSnap::of(s);
    // Each row: `ps-3 pe-3`, the 16 pt avatar and `gap-1.5` before its labels.
    let labels_w = (width - 12.0 - 12.0 - 16.0 - row::ROW_GAP).max(0.0);

    // `sticky top-0 bg-base pb-1 pt-6 md:pb-3 md:pt-12`.
    let mut header =
        col().key("home-sessions-header").w_full().pt(tier.pick(24.0, 48.0)).pb(tier.pick(4.0, 12.0)).fill(p.bg_base).sticky_top(0.0);
    let home_main = crate::plugin_host::home_main_slots(s, p);
    let ext_below = external::below_header(s, p, external_scope);
    let (ext_buckets, ext_has_more) = external::bucketed_entries(s, external_scope);
    let ext_labels = crate::external_sessions::disambiguated_titles(&ext_buckets.iter().flatten().copied().collect::<Vec<_>>());
    let has_any_external = ext_buckets.iter().any(|b| !b.is_empty());
    let has_above_list = !home_main.is_empty() || ext_below.is_some();
    let show_new_btn = (!groups.is_empty() || has_any_external) && can_create;
    header = header
        .child(search::field(s, p, selected, width, window_h, tier == Tier::Narrow, scoped, external_scope).paint_order(1))
        .children(external::filter_bar(s, p, external_scope));
    if show_new_btn && !has_above_list {
        // `absolute right-0 top-[108px] z-20`: on the first group's line, staying while the list
        // scrolls, under the search's results (`z-30`), and after the search in Tab order, as in
        // Desktop's DOM. `right-0` is physical, so it stays on the right right to left as well.
        // Pinned to the line's end, which mirrors: Desktop's `right-0` stays physical in a right-to-left
        // interface and lands on the first group's name; this sits at the left, clear of it.
        header = header.child(new_session_button(p).pin(None, Some(sticky_top), Some(0.0), None).paint_order(-1));
    }

    // The groups' `pt-1 md:pt-3 pb-16`; the empty state sits straight in the list.
    let active_days = (0..3).filter(|&day| groups.iter().any(|g| g.day == day) || !ext_buckets[day].is_empty());
    let count = active_days.clone().count();
    let older_title = if count == 1 { t!("sidebar.project.recentSessions") } else { t!("home.sessions.group.older") };
    let day_titles = [t!("home.sessions.group.today"), t!("home.sessions.group.yesterday"), older_title];
    // While the pointer is on the list its order holds, so no row moves under it (`list.rs`).
    // Every row stays a Tab stop of its own (matching Desktop's row buttons), while unmodified
    // `Up`/`Down`/`Home`/`End` also move scoped focus within `"groups"` after row prefetch runs.
    let mut list = col().key("groups").w_full().on_hover_change(|s: &mut App, inside, tx: &mut Tx| s.hold_home_order(inside, tx));
    if count > 0 || ext_has_more {
        list = list.role("list");
    }
    if count > 0 {
        list = list.pt(tier.pick(4.0, 12.0)).pb(64.0);
    }
    // Headers and rows are siblings, as Desktop's are, so a stuck header stays until the next
    // one, drawn over it, takes its place; its title fades out as that one comes up
    // (`packages/app/src/home/scroll.ts`: `fadeEnd = stickyTop + 16` over 16, opencode#64665).
    let mut row_idx = 0;
    let mut row_of = |ses: &SessionInfo, mb: f32| {
        let index = row_idx;
        row_idx += 1;
        col().key(format!("li-{}", ses.id)).role("listitem").w_full().child(row::list_row(
            s,
            p,
            ses,
            &snap,
            &nav_ids,
            nav_ids_ver,
            index,
            show_project,
            labels_w,
            tier,
            mb,
        ))
    };
    let (mut first_stop, mut last_stop): (Option<String>, Option<String>) = (None, None);
    let mut note_stop = |key: String| {
        if first_stop.is_none() {
            first_stop = Some(key.clone());
        }
        last_stop = Some(key);
    };
    let stacked = tier == Tier::Narrow;
    for (n, day) in active_days.enumerate() {
        let group = groups.iter().find(|g| g.day == day);
        let title = if day == 2 && count > 1 { day_titles[day] } else { group.map_or(day_titles[day], |g| g.title) };
        // `sticky h-7 ps-1.5 md:ps-3`, the label `text-muted [font-weight:440]`.
        let mut head = row()
            .key(format!("h-{title}"))
            .w_full()
            .h(28.0)
            .pl(tier.pick(6.0, 12.0))
            .center_y()
            .fill(p.bg_base)
            .sticky_top(sticky_top)
            .stuck_fade(16.0, 16.0)
            .child(text(title).font(HOME).color(p.muted));
        if n == 0 {
            // Only the first header carries `.home-session-group-header::before` and `::after`
            // (`packages/app/src/home/sessions/view.tsx` `elevated={index === 0}`,
            // `index.css:208-245`): a 12 pt cover above and 16 pt eased gradient below. It stays
            // stuck behind later headers while rising headers keep clear of the fading title.
            head = head.child(el().key("cover").absolute(0.0, -12.0).w_full().h(12.0).fill(p.bg_base)).child(
                el().key("shade")
                    .absolute(0.0, 28.0)
                    .w_full()
                    .h(16.0)
                    .linear_gradient(std::f32::consts::PI, session_view::style::eased_fade(p.bg_base)),
            );
        }
        // `gap-px pt-2 md:pt-4`, `mb-6` but the last. Rows are the list's own children, so one
        // that changes day glides to its new group rather than leaving one and entering another.
        list = list.child(head).child(el().key(format!("pad-{title}")).w_full().h(tier.pick(8.0, 16.0)));
        list = external::append_day_rows(
            s,
            p,
            list,
            group.map_or(&[][..], |g| g.rows.as_slice()),
            &ext_buckets[day],
            &ext_labels,
            external_scope,
            show_project,
            stacked,
            &mut row_of,
            &mut note_stop,
        );
        if let Some(g) = group {
            for f in &g.folds {
                note_stop(["fold-", title, "-", f.name].concat());
                let folded = if open {
                    f.sessions
                        .iter()
                        .map(|ses| {
                            note_stop(format!("r-{}", ses.id));
                            row_of(ses, 0.0)
                        })
                        .collect()
                } else {
                    vec![]
                };
                list = list.child(fold::view(p, title, f, open, folded, tier).role("listitem").mb(1.0));
            }
        }
        if n + 1 < count {
            list = list.child(el().key(format!("end-{title}")).w_full().h(23.0));
        }
    }
    if let Some(scope) = external_scope.filter(|_| ext_has_more) {
        list = list.child(col().key("li-ext-more").role("listitem").w_full().child(external::load_more_row(s, p, scope)));
    }
    if let (Some(first), Some(last)) = (first_stop, last_stop) {
        list = list.on_key(move |s: &mut App, ev, tx: &mut Tx| handle_groups_key(s, ev, tx, &first, &last));
    }
    let filtering = s.home_search_inline() && !s.search.text.trim().is_empty();
    let project_loading = selected.is_some() && {
        let (scope, _) = crate::home_search::HomeSearchHost::home_search_scope(s);
        s.kernel.slots.get(&crate::home_search::HOME_SEARCH).project_sessions.is_loading(&scope)
    };
    let waiting = crate::launch::waiting(s)
        || (s.live()
            && !crate::launch::offline(s)
            && !matches!(s.launch.phase(crate::projects::home::server(s).as_str()), Some(crate::launch::Phase::Connected)));
    if count == 0 && !ext_has_more && filtering {
        if !s.home_search_loading() {
            let query = s.search.text.trim();
            list = list.child(
                text(t!("home.sessions.search.noResults", query = query))
                    .key("home-search-empty")
                    .font(UI)
                    .color(p.muted)
                    .px(8.0)
                    .pt(24.0),
            );
        }
    } else if count == 0 && !ext_has_more && !waiting {
        // A scoped history read shouldn't unmount New session or flash a blank column
        // between two empty projects. Don't claim a populated server has no results yet.
        list = list.child(empty(p, can_create, project_loading && !s.sessions.is_empty()));
    }
    // The focused server's list phase (`load-machine.ts`): placeholder rows while it connects, a
    // notice while it can't be reached, signs us out or is too old, or its list failed.
    use opencode_servers::home_load::{Failure, ListView, Unavailable};
    let list = match crate::projects::home::list_view(s) {
        ListView::Ready { .. } => list,
        ListView::Loading { skeleton } => {
            // A server that took the launch's connection and hasn't answered says so (`Link::Slow`).
            let slow = matches!(
                crate::reconnect::link_of(s, crate::servers::runtime::active(s).as_str()),
                opencode_kit::servers::link::Link::Slow { .. }
            );
            let note = slow.then(|| {
                rune::text(t!("rune.session.slowCopy").to_owned()).key("home-slow").font(crate::view::UI_SMALL).color(p.faint).mb(8.0)
            });
            col().key("groups").w_full().children(note).children(skeleton.then(|| placeholder_rows(p, tier, show_project)))
        }
        ListView::Unavailable(reason) => {
            let title = match reason {
                Unavailable::Offline => t!("session.error.unreachable"),
                Unavailable::Auth => t!("session.error.signedOut"),
                Unavailable::Incompatible => t!("session.error.incompatible"),
            };
            let can_retry =
                reason == Unavailable::Offline || (reason == Unavailable::Auth && crate::projects::home::server(s).is_sidecar());
            col().key("groups").w_full().child(unavailable(p, title, None, can_retry))
        }
        ListView::Error(failure) => {
            let why = match failure {
                Failure::Timeout => t!("home.sessions.load.timeout").to_owned(),
                Failure::Rejected(message) => message,
            };
            col().key("groups").w_full().child(unavailable(p, t!("home.sessions.load.failed"), Some(why), true))
        }
    };
    // `HomeSessionsView`'s `<section>` reveals the page's thumb (`thumbHoverTarget`). Only the
    // wide grid caps it (`lg:grid-cols-[280px_minmax(0,720px)]`); below that it takes the grid.
    // When `home.main` slots are present, anchor `new_session_button` to the top of the session
    // list instead of hanging it off the sticky search header over the plugin slot content.
    let list = if show_new_btn && has_above_list {
        col().key("home-list-wrap").w_full().child(list).child(new_session_button(p).pin(
            None,
            Some(tier.pick(4.0, 12.0)),
            Some(0.0),
            None,
        ))
    } else {
        list
    };
    let column = col().key("home-column").grow(1.0).shrink().min_w(0.0);
    let column = if tier == Tier::Wide { column.max_w(SESSIONS_MAX) } else { column };
    column
        .child(header)
        .children(ext_below)
        .children((!home_main.is_empty()).then(|| col().key("plugin-home-main").w_full().pb(12.0).gap(8.0).children(home_main)))
        .child(list)
        .scroll_bar_hover("home")
}
