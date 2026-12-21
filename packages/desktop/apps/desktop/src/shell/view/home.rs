use super::*;
use opencode_i18n::t;
use rune_kit::{ButtonVariant, ScrollBar, ScrollBarStyle};

pub(crate) mod browse;
mod column;
mod external;
pub(crate) mod fold;
pub(crate) mod list;
pub(crate) mod projects;
mod row;
mod search;
mod servers;
pub(crate) mod tip;

pub(crate) use projects::home_projects_popover;

// ---------------------------------------------------------------------------------------------
// Home (`home/route.tsx`): projects (`home/projects/view.tsx`) beside recent sessions by day
// (`home/sessions/view.tsx`), in a centred `max-w-[1056px]` grid that scrolls as one.

fn handle_groups_key(s: &App, ev: &rune::KeyEvent, tx: &mut Tx, first: &str, last: &str) -> bool {
    if ev.mods != rune::Mods::default()
        || tx.key_modifier_state().hyper()
        || tx.key_modifier_state().xkb_meta()
        || !matches!(ev.key, Key::Home | Key::End | Key::Up | Key::Down)
        || s.kernel.slots.get(&crate::session_menu::MENUS).renaming().is_some()
    {
        return false;
    }
    if let Some(focused) = tx.focused()
        && tx.input_at_visual_edge(focused, true).is_some()
    {
        return false;
    }
    match ev.key {
        Key::Home => {
            tx.scroll_into_view_in("home", first);
            tx.focus_in("groups", first, true);
        }
        Key::End => {
            tx.scroll_into_view_in("home", last);
            tx.focus_in("groups", last, true);
        }
        Key::Up => tx.focus_previous_in("groups", true),
        Key::Down => tx.focus_next_in("groups", true),
        _ => return false,
    }
    true
}

/// Tailwind's `lg` and `md` breakpoints, on the window's width as Desktop's media queries are.
const LG: f32 = 1024.0;
const MD: f32 = 768.0;

/// Which of Desktop's three Home layouts the window's width picks (`route.tsx`).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tier {
    /// Under 768: the projects as a dropdown above the sessions.
    Narrow,
    /// 768 to 1023: the projects column has no room beside the sessions, so the picker is in
    /// the search field (`route.tsx` `tablet`); Settings and Help along the foot.
    Medium,
    /// 1024 and up: `grid-cols-[256px_minmax(0,720px)]`, Settings and Help under the projects.
    Wide,
}

impl Tier {
    fn of(window_w: f32) -> Tier {
        if window_w >= LG {
            Tier::Wide
        } else if window_w >= MD {
            Tier::Medium
        } else {
            Tier::Narrow
        }
    }

    fn pick<T>(self, narrow: T, wide: T) -> T {
        if self == Tier::Narrow { narrow } else { wide }
    }

    /// The sticky search header's height plus the list's top padding, where the group headers
    /// stick and the New session button sits (`top-[68px] md:top-[108px]`).
    fn header_top(self) -> f32 {
        self.pick(68.0, 108.0)
    }
}

/// Whether the project picker sits in the search field, not in a column or a bar of its own
/// (`route.tsx` `scoped`): a window between `md` and `lg`. For code outside the page's own
/// build, from the window's width as last laid out.
pub(super) fn scoped() -> bool {
    rune::memo::layout_with("zoom", |r| r[2]).is_some_and(|w| Tier::of(w) == Tier::Medium)
}

/// A pick from the picker in the search field (`route.tsx` `onPick`): the search closes, as a
/// pick from the projects column does by pressing outside it. An inline search filters the list
/// in place, so its query carries over to the new project.
pub(super) fn picked(s: &mut App, tx: &mut Tx) {
    if scoped() && !s.home_search_inline() && !s.search.text.is_empty() {
        s.clear_home_search(false, tx);
    }
}

/// `max-w-[1056px]`, and the 256 pt projects column 32 from the sessions (`lg:gap-8`): the
/// columns Settings' sidebar and content line up with (opencode#65998).
/// Home's labels: Desktop's rows, headings and project list leave letter-spacing normal (13 px at
/// 440 or 530), where its controls take -0.04 (`UI`), on Desktop's 24 px line: a 16 pt line centred
/// in the row put the text half a device pixel lower at 1.875x, a pixel lower once rounded.
const HOME: rune::TextStyle = rune::TextStyle::new(13.0, 440.0).lh(24.0);
const HOME_MED: rune::TextStyle = rune::TextStyle::new(13.0, 530.0).lh(24.0);

const GRID_MAX: f32 = 1056.0;
/// Consolidated navigation's single-column width (`max-w-[768px]`).
const SCOPED_MAX: f32 = 768.0;
const PROJECTS_W: f32 = 256.0;
const GRID_GAP: f32 = 32.0;
const SESSIONS_MAX: f32 = 720.0;

/// Quantizes `window` to the only values `home` observes: `Tier::of(w)` breakpoints (`MD`/`LG`)
/// and `search::panel`'s `max_h` clamp (`min(320, 0.4 * h)`, saturated at `800 pt`).
pub(super) fn quantize_window([w, h]: [f32; 2]) -> [f32; 2] {
    let qw = if !w.is_finite() || w <= 0.0 {
        0.0
    } else if w >= LG {
        LG
    } else if w >= MD {
        MD
    } else {
        1.0
    };
    let qh = if !h.is_finite() || h <= 0.0 { 0.0 } else { h.min(800.0) };
    [qw, qh]
}

/// Untracked inputs shared between `home-region` and its nested `home-grid` region.
pub(super) fn shared_stamp(s: &App, p: &Pal) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::hash::DefaultHasher::new();
    (
        super::shell_region_stamp(p),
        crate::speech::listening(s),
        crate::external_sessions::version(s),
        external::bar_height(s).to_bits(),
        (crate::start_location::no_project(s), s.settings.start_in, crate::start_location::server_directory(s)),
        (super::project_servers_stamp(), crate::projects::home::store_version(), s.session_search.version()),
        crate::plugin_host::ui::slots::slot_surfaces_version(s, opencode_plugin_spec::SlotName::HomeMain),
        ["home-projects-scroll", "home-projects-menu-scroll", "home-search-list", "browse-projects-scroll"]
            .map(|k| session_view::scroller::gutter(k) > 0.0),
    )
        .hash(&mut h);
    h.finish()
}

/// Keep connection recovery available when an empty window cannot start a session.
pub(crate) fn connection_required(s: &App) -> bool {
    crate::launch::offline(s)
        || (s.live() && crate::servers::local_server_disabled() && crate::servers::registry::visible(s).is_empty())
}

fn home_heading() -> El {
    el().key("home-heading").absolute(0.0, 0.0).w_full().h(1.0).role("heading").level(1).label_static(t!("home.title"))
}

pub(super) fn connection(s: &App, p: &Pal) -> El {
    if !connection_required(s) {
        return el();
    }
    let body = if crate::servers::local_server_disabled() && crate::servers::registry::visible(s).is_empty() {
        no_servers_connected_home(p)
    } else if servers::grouped(s) {
        col().w_full().grow(1.0).center().child(col().w_full().max_w(460.0).child(servers::groups(s, p, false, 460.0)))
    } else {
        no_server_home(s, p)
    };
    body.children(crate::speech::listening(s).then(home_heading))
}

/// Home in the panel `panel` big, in a window `window` big (zeros when unknown: a story).
pub(crate) fn home(s: &App, p: &Pal, [panel_w, panel_h]: [f32; 2], window: [f32; 2]) -> El {
    if connection_required(s) {
        return connection(s, p);
    }
    let panel = if panel_w > 0.0 { panel_w } else { 1280.0 / s.effective_zoom().max(1e-3) - s.sidebar_shown_w() - 16.0 };
    let window_w = if window[0] > 0.0 { window[0] } else { panel + s.sidebar_shown_w() + 16.0 };
    let window_h = if window[1] > 0.0 { window[1] } else { 800.0 };
    let tier = Tier::of(window_w);
    // `px-3 lg:px-6`.
    let pad = if tier == Tier::Wide { 24.0 } else { 12.0 };
    // `scoped`: between md and lg the picker moves into the search field.
    let scope = tier == Tier::Medium;
    let grid_max = if scope { SCOPED_MAX } else { GRID_MAX };
    let grid_w = panel.min(grid_max) - 2.0 * pad;
    let column_w = if tier == Tier::Wide && !scope { (grid_w - PROJECTS_W - GRID_GAP).min(SESSIONS_MAX) } else { grid_w };
    let external_scope = crate::external_sessions::view_scope(s);
    let sticky_top = tier.header_top() + external::bar_height(s);
    // Isolate `home-grid` (projects column, search, grouped session rows) from raw `panel_w`
    // above `grid_max`: wide-window sidebar toggles still update `gutter_end` on the outer
    // scroller while reusing the entire `home-grid` subtree untouched.
    let grid_inputs = (
        shared_stamp(s, p),
        tier as u8,
        scope,
        column_w.to_bits(),
        if tier == Tier::Wide && !scope { panel_h.to_bits() } else { 0 },
        320.0f32.min(window_h * 0.4).to_bits(),
    );
    let grid = rune::region_with("home-grid", grid_inputs, || {
        let selected = s.home_selected();
        let sessions = column::sessions_column(s, p, selected, tier, scope, column_w, window_h, sticky_top, external_scope.as_ref());
        match tier {
            _ if scope => col().key("home-grid").w_full().max_w(SCOPED_MAX).px(pad).child(sessions),
            Tier::Wide => row()
                .key("home-grid")
                .w_full()
                .max_w(GRID_MAX)
                .px(pad)
                .gap(GRID_GAP)
                .child(projects::column(s, p, selected, true, panel_h))
                .child(sessions),
            Tier::Medium | Tier::Narrow => col().key("home-grid").w_full().max_w(GRID_MAX).px(pad).child(sessions),
        }
    });
    // Out of the Tab order, as Desktop's `ScrollView` (`tabIndex={-1}`, opencode#65758): the items
    // inside take Tab focus, and a click still focuses it so the keys scroll it. No ring
    // (opencode#65690).
    let viewport = col()
        .w_full()
        .shrink()
        .min_h(0.0)
        .clip_soft(0.0)
        .focusable(true)
        .tab_index(-1)
        .role("region")
        .label_static(t!("home.title"))
        .no_focus_ring()
        .scroll_margin(16.0)
        .on_wheel(|s: &mut App, _, tx: &mut Tx| {
            list::on_home_wheel(s, tx);
            false
        })
        .on_scroll_offset(list::watch_home_scroll(s, list::ScrollTarget::Home));
    // The thumb sits in the sessions column's 12 pt gutter under its sticky header, in a track as
    // long as the page below it, shown while the pointer is on that column (`route.tsx:34-40`,
    // `sessions/view.tsx`'s `home-session-scroll-track`).
    let bar = ScrollBarStyle::scroll_view(&crate::palette::kit(p))
        .hover_target()
        .track_offset(sticky_top, gutter_end(panel, grid_max, pad));
    let scroller = session_view::scroller::scroller("home")
        .bar(session_view::scroller::Bar::Styled(bar))
        .build::<App>(p, viewport, col().key("home-content").w_full().items_center().child(grid))
        .grow(1.0);
    let mut page = col().key("home-page").grow(1.0).w_full().h_full().children(crate::speech::listening(s).then(home_heading));
    if tier == Tier::Narrow {
        // `relative z-40 -mb-3 shrink-0 px-3 pt-3`.
        // Stacks over the Home scroller only, not over the shell's drawer scrim.
        page = page.child(
            row()
                .key("home-projects-bar")
                .w_full()
                .px(12.0)
                .pt(12.0)
                .mb(-12.0)
                .child(projects::dropdown_trigger(s, p, s.home_selected()))
                .paint_order(1),
        );
    }
    // The scroller takes what the dropdown and the foot leave; the provider tip floats over its foot (#64885).
    page = page.child(col().key("home-body").w_full().grow(1.0).shrink().min_h(0.0).child(scroller).children(tip::tip(s, p)));
    if tier == Tier::Medium {
        // `hidden shrink-0 px-3 py-2 md:block lg:hidden`: a row, Settings and Help at its ends.
        page = page.child(projects::utility(p, false).key("home-utility-foot").px(12.0).py(8.0));
    }
    page
}

/// How far in from the page's end the sessions column's gutter ends: the grid is centred at most
/// `grid_max` wide, the column ends `pad` in from it, and its 12 pt track lies past the column
/// (`-mr-3`).
fn gutter_end(panel: f32, grid_max: f32, pad: f32) -> f32 {
    (panel - panel.min(grid_max)) / 2.0 + pad - 12.0
}

fn new_session_row(p: &Pal, key: &'static str, px: f32, icon_color: Color, label_color: Color, label_font: TextStyle) -> El {
    row()
        .key(key)
        .role("button")
        .label_static(t!("command.session.new"))
        .h(28.0)
        .px(px)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .hover(p.hover)
        .press(p.pressed)
        .preserve_focus_on_press(true)
        .on_press(|s: &mut App, tx: &mut Tx| s.new_session(tx))
        .child(icon(&ic::EDIT, 16.0).color(icon_color))
        .child(text(t!("command.session.new")).font(label_font).color(label_color))
}

/// The ghost-muted New session button (`h-7 px-2 [font-weight:530]`, the `edit` icon).
fn new_session_button(p: &Pal) -> El {
    // A `button-v2`: figures at one width (`button.css:21`).
    new_session_row(p, "new-session", 8.0, p.icon_muted, p.muted, UI_MED.features("\"tnum\""))
}

/// `HomeSessionsEmpty`: centred 52 below the list's top, 16 apart: the title, the line under it
/// and, when a session can start, a neutral New session button. Official's `home-sessions-list`
/// carries `-mr-3` while `HomeSessionsEmpty` uses `px-6` without the non-empty list's `pr-3`,
/// shifting its centre +6 pt (`pl(36.0).pr(24.0)`).
fn empty(p: &Pal, can_create: bool, loading: bool) -> El {
    let caption = |el: El| if loading { el.opacity(0.0).a11y_hidden() } else { el };
    let mut e = col()
        .key("home-empty")
        .w_full()
        .pl(36.0)
        .pr(24.0)
        .pt(52.0)
        .gap(16.0)
        .items_center()
        .child(caption(text(t!("home.sessions.empty")).font(UI_MED).color(p.text)))
        .child(caption(text(t!("home.sessions.empty.description")).font(UI.lh(20.0)).color(p.muted).mb(4.0)));
    if can_create {
        e = e.child(
            new_session_row(p, "home-empty-new", 11.0, p.text, p.text, UI_MED.lh(20.0))
                .fill(p.q.neutral)
                .elevate(opencode_ui::toast::neutral_lift(p)),
        );
    }
    e
}

/// `HomeSessionsUnavailable`: centred 52 below the list's top, 16 apart: the title (13 at 530),
/// what went wrong (13 on 20, muted), and Try again (a neutral button).
fn unavailable(p: &Pal, title: &str, description: Option<String>, retry: bool) -> El {
    let mut e = col()
        .key("home-sessions-unavailable")
        .role("status")
        .w_full()
        .px(24.0)
        .pt(52.0)
        .gap(16.0)
        .items_center()
        .child(text(title.to_owned()).font(UI_MED).color(p.text));
    if let Some(d) = description {
        e = e.child(text(d).font(UI.lh(20.0)).color(p.muted).wrap().align(rune::Align::Center).mb(4.0));
    }
    if retry {
        e = e.child(
            crate::widgets::button(t!("common.retry"), rune_kit::ButtonVariant::Neutral)
                .on_press(|s: &mut App, tx: &mut Tx| crate::projects::home::retry(s, tx))
                .build(&crate::palette::kit(p))
                .key("home-sessions-retry"),
        );
    }
    e
}

/// `HomeSessionSkeleton`: past the 28 pt header's room, six 40 pt rows `gap-px` (`pt-2
/// md:pt-4`): a 16 pt square and a bar, each in layer-02 (the project's bar in layer-01 when
/// rows show it), the bars as wide as Desktop's.
fn placeholder_rows(p: &Pal, tier: Tier, show_project: bool) -> El {
    const WIDTHS: [f32; 6] = [56.0, 38.0, 66.0, 46.0, 30.0, 52.0];
    let mut rows = col()
        .key("home-session-skeleton")
        .w_full()
        .pt(tier.pick(4.0, 12.0))
        .pr(12.0)
        .child(el().h(28.0))
        .child(el().h(tier.pick(8.0, 16.0)));
    for (i, width) in WIDTHS.iter().enumerate() {
        let bar = row().key("bar").grow(1.0).shrink().min_w(0.0).child(el().w_frac(width / 100.0).h(8.0).radius(4.0).fill(p.layer2));
        rows = rows.child(
            row()
                .key(format!("placeholder-{i}"))
                .w_full()
                .h(if tier == Tier::Narrow && show_project { 48.0 } else { 40.0 })
                .pl(tier.pick(6.0, 12.0))
                .pr(tier.pick(12.0, 40.0))
                .gap(tier.pick(8.0, 6.0))
                .mb(1.0)
                .center_y()
                .child(el().size(16.0, 16.0).radius(4.0).fill(p.layer2))
                .child(bar)
                .children(show_project.then(|| el().w(64.0).h(8.0).radius(4.0).fill(p.layer1))),
        );
    }
    rows
}

/// [`row::list_row`] as a wide Home draws it, for the storybook.
#[cfg(feature = "stories")]
pub(crate) fn session_row(s: &App, p: &Pal, ses: &SessionInfo, nav_ids: &std::rc::Rc<Vec<String>>, index: usize) -> El {
    let snap = list::HomeStatusSnap::of(s);
    let nav_ver = row::nav_ids_version(nav_ids);
    row::list_row(s, p, ses, &snap, nav_ids, nav_ver, index, true, SESSIONS_MAX - 46.0, Tier::Wide, 0.0)
}

/// A middle click, or ⌘-click (Ctrl+click off macOS) without Shift or Alt, opens a session as a
/// tab behind the page, as a browser opens a link (`home/sessions/open.ts`).
pub(super) fn opens_in_background(tx: &Tx) -> bool {
    match tx.button() {
        rune::PointerButton::Middle => true,
        rune::PointerButton::Primary => {
            let m = tx.mods();
            let primary =
                if tx.key_platform() == rune::KeyPlatform::Mac { (m.cmd || m.logo) && !m.ctrl } else { (m.ctrl || m.cmd) && !m.logo };
            !m.shift && !m.alt && primary
        }
        _ => false,
    }
}

/// The pointer on a session row or search result: it shows its worktree and branch, and its
/// page starts loading after hover settles (suppressed while scrolling so trackpad flings do not
/// rebuild Home or wake prefetches on every row passing under the cursor).
pub(super) fn hover_session(s: &mut App, id: &str, inside: bool, tx: &mut Tx) -> bool {
    list::on_home_row_hover(s, id, inside, false, tx)
}

/// `createAltHold`: while Alt is held on Desktop, every Home row and search result shows its
/// worktree and branch, and their branches load (`alt-hold.ts`, `onRevealLocations`).
pub(crate) fn home_modifiers(s: &mut App, mods: rune::Mods, tx: &mut Tx) {
    if *s.kernel.slots.untracked(&crate::attachments::SHIFT_HELD) != mods.shift {
        *s.kernel.slots.get_mut(&crate::attachments::SHIFT_HELD) = mods.shift;
    }
    let alt_only = mods.alt && !mods.cmd && !mods.ctrl && !mods.shift;
    if *s.kernel.slots.untracked(&crate::attachments::ALT_HELD) != alt_only {
        *s.kernel.slots.get_mut(&crate::attachments::ALT_HELD) = alt_only;
    }
    // The quote comment editor shows its alternate send while Mod is held, and tab avatars show
    // 1..9 shortcut numbers after holding Mod alone for 400 ms (#63089).
    let quote = crate::quote::editor::modifiers(s, mods, tx);
    let line_comment = crate::line_comments::modifiers(s, mods, tx);
    #[cfg(not(target_arch = "wasm32"))]
    let browser_comment = {
        if rune::Tracked::untracked(&s.workspace_panes.browser).shift_held != mods.shift {
            s.workspace_panes.browser.shift_held = mods.shift;
        }
        crate::surfaces::browser::comment::modifiers(s, mods, tx)
    };
    #[cfg(target_arch = "wasm32")]
    let browser_comment = false;
    let hints = crate::tab_hints::modifiers(s, mods, tx);
    let sidebar_sel = super::sidebar::selection::on_modifiers(s, mods);
    if s.kernel.slots.get(&crate::home_search::HOME_SEARCH).alt_held == mods.alt {
        if quote || line_comment || browser_comment || hints || sidebar_sel {
            return;
        }
        return tx.live_only();
    }
    s.kernel.slots.get_mut(&crate::home_search::HOME_SEARCH).alt_held = mods.alt;
    tx.instant();
}

/// `--service` writes the server's address and password to `service.json`, where the app finds them;
/// a plain `opencode serve` (2.x) makes up a password the app can't know, and shows Signed out.
const SERVE_CMD: &str = "opencode serve --service";

fn no_server_home(s: &App, p: &Pal) -> El {
    let addr = match (&s.launch.story_addr, &*s.source) {
        (Some(a), _) => a.as_str(),
        (None, crate::Source::Live { server, .. }) => server.base.as_str(),
        (None, crate::Source::Fixture) => opencode_kit::client::DEFAULT_SERVER,
    };
    // Only the local default is a server to start; any other address is one to reach.
    let local = addr == opencode_kit::client::DEFAULT_SERVER;
    let checking = crate::launch::checking(s);
    let copy_key = "no-server-copy";
    let cmd_row = row()
        .key("no-server-cmd")
        .w_full()
        .h(36.0)
        .pl(12.0)
        .pr(6.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .fill(p.bg_base)
        .box_shadow(Pal::ring_out(p.ring))
        .child(text(SERVE_CMD).font(CODE).color(p.text).grow(1.0).shrink().truncate_fade())
        .child(
            row()
                .key(copy_key)
                .role("button")
                .label_static(t!("rune.home.noServer.copyCommand"))
                .help(t!("rune.home.noServer.copyCommand"))
                .size(24.0, 24.0)
                .center()
                .radius(4.0)
                .hover(p.hover)
                .press(p.pressed)
                .hover_motion(INSTANT, INSTANT)
                .on_press(move |s: &mut App, tx: &mut Tx| {
                    tx.copy(SERVE_CMD);
                    s.mark_copied(copy_key, tx);
                })
                .child({
                    let _ = &*s.timeline_fx.copied;
                    crate::copied::glyph(s, copy_key, 14.0, p.icon_muted)
                }),
        );

    let mut retry = row()
        .key("no-server-retry")
        .role("button")
        .label(if checking { t!("rune.home.noServer.checking") } else { t!("rune.home.noServer.retry") })
        .h(30.0)
        .px(12.0)
        .center()
        .radius(6.0)
        .fill(p.bg_base)
        .box_shadow(Pal::ring_out(p.ring))
        .hover(if checking { p.bg_base } else { p.hover })
        .hover_motion(INSTANT, INSTANT)
        .child(
            text(if checking { t!("error.page.action.checking") } else { t!("rune.home.noServer.retryShort") })
                .font(UI_MED)
                .color(if checking { p.faint } else { p.text }),
        );
    if !checking {
        retry = retry.press(p.pressed).on_press(|s: &mut App, tx: &mut Tx| crate::launch::retry(s, tx));
    }

    let kit = &crate::palette::kit(p);
    let add_server = (!cfg!(target_arch = "wasm32")).then(|| {
        crate::widgets::button(t!("dialog.server.add.button"), ButtonVariant::Neutral)
            .icon(&ic::PLUS)
            .on_press(|s: &mut App, tx: &mut Tx| crate::servers::dialog::open(s, None, tx))
            .build(kit)
            .key("no-server-add")
    });
    let disable_local = (local && crate::servers::has_local_server_slot()).then(|| {
        crate::widgets::button(t!("rune.server.menu.disableLocal"), ButtonVariant::GhostMuted)
            .on_press(|s: &mut App, tx: &mut Tx| s.set_disable_local_server(true, tx))
            .build(kit)
            .key("no-server-disable-local")
    });

    let card = col()
        .key("no-server")
        .w_full()
        .max_w(460.0)
        .padding(20.0)
        .gap(14.0)
        .radius(10.0)
        .fill(p.layer2)
        .box_shadow(Pal::ring_out(p.ring))
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(
                    text(if local { t!("rune.home.noServer.title") } else { t!("rune.home.noServer.remoteTitle") })
                        .font(H2)
                        .color(p.text),
                )
                .child(
                    text(if local {
                        t!("rune.home.noServer.description").to_owned()
                    } else {
                        t!("rune.home.noServer.remoteDescription", address = addr)
                    })
                    .font(PROMPT)
                    .color(p.muted)
                    .wrap(),
                ),
        )
        .children(local.then_some(cmd_row))
        .child(row().w_full().gap(8.0).center_y().child(retry).children(add_server).children(disable_local));

    // `connect-server`: a plain `overflow: auto` box's bar (`servers/connect/screen.css:5-7`).
    session_view::scroller::scroller("home").build::<App>(
        p,
        col().grow(1.0).w_full().clip_soft(0.0),
        col().key("home-content").w_full().center().px(24.0).pt(96.0).child(card),
    )
}

fn no_servers_connected_home(p: &Pal) -> El {
    let forced = crate::servers::local_server_forced_disabled();
    let kit = &crate::palette::kit(p);
    let add = crate::widgets::button(t!("dialog.server.add.button"), ButtonVariant::Contrast)
        .icon(&ic::PLUS)
        .on_press(|s: &mut App, tx: &mut Tx| crate::servers::dialog::open(s, None, tx))
        .build(kit)
        .key("no-servers-add");
    let mut enable = crate::widgets::button(t!("rune.server.menu.enableLocal"), ButtonVariant::Neutral)
        .disabled(forced)
        .on_press(|s: &mut App, tx: &mut Tx| s.set_disable_local_server(false, tx))
        .build(kit)
        .key("no-servers-enable-local");
    if forced {
        enable = enable.help(t!("rune.settings.servers.localForcedDisabled"));
    }
    let desc = if forced { t!("rune.home.noServers.forcedDescription") } else { t!("rune.home.noServers.description") };
    let card = col()
        .key("no-servers-connected")
        .w_full()
        .max_w(460.0)
        .padding(20.0)
        .gap(14.0)
        .radius(10.0)
        .fill(p.layer2)
        .box_shadow(Pal::ring_out(p.ring))
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(text(t!("rune.home.noServers.title")).font(H2).color(p.text))
                .child(text(desc).font(PROMPT).color(p.muted).wrap()),
        )
        .child(row().w_full().gap(8.0).center_y().child(add).child(enable));
    session_view::scroller::scroller("home").build::<App>(
        p,
        col().grow(1.0).w_full().clip_soft(0.0),
        col().key("home-content").w_full().center().px(24.0).pt(96.0).child(card),
    )
}

#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
mod no_server_story {
    use rune::{El, Play, col};

    use crate::App;
    use crate::palette::Pal;
    use crate::stories::{Story, Trigger, replay, stage};

    const VARIANTS: &[(&str, usize)] = &[("Disconnected", 0), ("Checking", 1), ("Other address", 2)];
    const KEYS: &[Trigger] = &[
        replay(open),
        Trigger {
            key: 'c',
            label: "Toggle checking",
            run: |s, tx| {
                tx.instant();
                let checking = !crate::launch::checking(s);
                crate::launch::story_offline(s, checking);
            },
        },
    ];

    fn setup(s: &mut App) {
        *s.route = crate::Route::Home;
        s.sessions.clear();
        s.tabs.clear();
        s.projects.clear();
        crate::launch::story_offline(s, s.fixture_run.variant == 1);
        s.launch.story_addr = (s.fixture_run.variant == 2).then(|| "http://127.0.0.1:14096".to_owned());
    }

    fn open(s: &mut App, tx: &mut Play<App>) {
        setup(s);
        tx.instant();
    }

    fn view(s: &App, p: &Pal) -> El {
        col()
            .key("story-no-server")
            .w(760.0)
            .h(440.0)
            .radius(10.0)
            .fill(p.bg_base)
            .box_shadow(Pal::ring_out(p.ring))
            .clip_soft(0.0)
            .child(super::home(s, p, [760.0, 440.0], [0.0, 0.0]))
    }

    rune_register::register!(crate::stories::STORY_LIST: Story = [
        Story { path: "Home/No server", scene: |s| { setup(s); stage(s, view); }, knobs: &[], keys: KEYS, variants: VARIANTS },
    ]);

    rune_register::register!(crate::scenes::SCENE_LIST: crate::scenes::Scene = [
        ("no-server", setup),
        ("no-server-remote", |s| { *s.fixture_run.variant = 2; setup(s) }),
    ]);
}
