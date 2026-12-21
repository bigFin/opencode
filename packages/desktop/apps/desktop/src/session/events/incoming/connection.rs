use super::{App, Incoming, Tracked, Tx, failed, reconnect, status_toast};

/// The stream's own news: it came back, or a line about it.
pub(super) fn message(s: &mut App, m: Incoming, tx: &mut Tx) -> bool {
    match m {
        Incoming::Reconnected => {
            tx.animated();
            if let crate::Source::Live { server, .. } = Tracked::untracked(&s.source) {
                server.invalidate_inflight_gets();
            }
            let active_server = crate::servers::runtime::active(s).clone();
            // Even a brief disconnect can hide a credential switch.
            s.refresh_external_sessions_on_event(&active_server, None, tx);
            // Match official `case "server.connected"` (`packages/client/src/solid/data.ts:706-745`):
            // keep brief transient reconnects lean via `ensure_active` (retrying only missing/failed
            // catalogs including Integrations), while running a full `refresh` after prolonged
            // outages, offline/auth recovery, server version changes, or empty loaded catalogs.
            if reconnect::should_refresh_catalogs(s, &active_server) {
                crate::connect::picker_reads::refresh(s);
            } else {
                const RECONNECT_LISTS: [crate::connect::PickerList; 5] = [
                    crate::connect::PickerList::Providers,
                    crate::connect::PickerList::Config,
                    crate::connect::PickerList::Models,
                    crate::connect::PickerList::Agents,
                    crate::connect::PickerList::Integrations,
                ];
                crate::connect::picker_reads::ensure_active(s, &RECONNECT_LISTS, true, tx);
            }
            s.windows_forgotten();
            crate::session::media::invalidate(s, None);
            crate::start_location::ask(s);
            crate::location_missing::reconnected(s, tx);
            s.sidebar_inbox.branches.reconnected(&active_server);
            // Re-fetch slash commands and mention catalogs after reconnect (`packages/client/src/solid/data.ts:2541-2544`).
            s.kernel.slots.get_mut(&crate::add_menu::ADD_MENU).slash.invalidate(&active_server, None);
            crate::automations::source::invalidate_commands(s, &active_server, None, true);
            s.kernel.slots.get_mut(&crate::mentions::MENTIONS).invalidate_catalog(
                &active_server,
                None,
                crate::servers::runtime::same_peer_key,
            );
            reconnect::back(s);
            crate::plugin_host::bridge::servers::on_stream_up(s, &active_server);
            // Terminals that failed under the old connection attach again (`server.connected`).
            crate::terminal::split::note_server_connected(s);
            s.pump_outbox();
            crate::session_viewed::connected(s);
            s.stream_back();
            s.check_sends();
            s.reconnected_starts(tx);
            s.resync_view();
            crate::session_state::reconnected(s, tx);
            s.kernel.slots.get_mut(&crate::mentions::SESSION_REFS).clear();
            crate::settings::on_invalidate(s, crate::settings::SettingsInvalidation::ServerReconnected(&active_server));
            crate::session::meta::flags::reset_server(s);
            #[cfg(not(target_arch = "wasm32"))]
            {
                crate::surfaces::browser::rpc::on_sse_connected(s, &active_server);
                if crate::servers::runtime::is_local_sidecar(&active_server) {
                    crate::plugin_host::on_sidecar_plugins_updated(s, &active_server);
                }
            }
            // A restarted server forgets its file watches (`server.connected` in Desktop), and a
            // change made meanwhile went unreported.
            if let Some(m) = crate::files::split::ready_module(s) {
                (m.watch_connected)(s, true);
            }
        }
        // The first open: the link was never down, but the health poll can stand down now.
        Incoming::Opened => {
            reconnect::back(s);
            crate::inbox_model::retry_failed_archived(s);
            let active_server = crate::servers::runtime::active(s).clone();
            reconnect::note_server_version(s, &active_server);
            crate::plugin_host::bridge::servers::on_stream_up(s, &active_server);
            crate::start_location::ask(s);
            s.reconnected_starts(tx);
            if let Some(m) = crate::files::split::ready_module(s) {
                (m.watch_connected)(s, false);
            }
            #[cfg(not(target_arch = "wasm32"))]
            crate::surfaces::browser::rpc::on_sse_connected(s, &active_server);
        }
        Incoming::Status(e) => status_toast::from_server(s, e),
        Incoming::Failed(e) => failed(s, e, tx),
        Incoming::ActiveFailed(e) => reconnect::active_failed(s, &e, tx),
        Incoming::StreamDown(e) => {
            let active_server = crate::servers::runtime::active(s).clone();
            #[cfg(not(target_arch = "wasm32"))]
            crate::surfaces::browser::rpc::on_sse_disconnected(s, &active_server);
            crate::plugin_host::bridge::servers::on_stream_down(s, &active_server, tx);
            reconnect::stream_down(s, e, tx);
        }
        Incoming::Unanswered(e) => {
            let active_server = crate::servers::runtime::active(s).clone();
            crate::plugin_host::bridge::servers::on_stream_down(s, &active_server, tx);
            reconnect::unanswered(s, e, tx);
        }
        _ => {}
    }
    true
}
