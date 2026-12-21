use super::{AcpExternalSession, EntryKey, ExternalEntry, HashMap};

fn short_prefix(id: &str, max: usize) -> String {
    id.chars().take(max).collect()
}

pub(crate) fn short_tail(id: &str, max: usize) -> String {
    match id.char_indices().rev().nth(max) {
        Some((i, c)) => format!("…{}", &id[i + c.len_utf8()..]),
        None => id.to_owned(),
    }
}

fn base_title(session: &AcpExternalSession) -> String {
    match session.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => t.to_owned(),
        None => format!("Session {}", short_prefix(&session.session_id, 8)),
    }
}

pub(crate) fn disambiguated_titles<'a>(entries: &[&'a ExternalEntry]) -> HashMap<EntryKey<'a>, String> {
    let mut groups = HashMap::<String, Vec<&ExternalEntry>>::new();
    for &entry in entries {
        groups.entry(base_title(&entry.session)).or_default().push(entry);
    }
    let mut labels = HashMap::with_capacity(entries.len());
    for (title, matches) in groups {
        if let [entry] = matches.as_slice() {
            labels.insert(entry.identity(), title);
            continue;
        }
        let mut sorted = matches;
        sorted.sort_unstable_by_key(|entry| entry.session.session_id.as_str());
        // Only sorted neighbours can share a longer prefix. Equal IDs use the request directory.
        for (i, entry) in sorted.iter().enumerate() {
            let id = &entry.session.session_id;
            let mut len = 8;
            let mut duplicate = false;
            for other in [i.checked_sub(1), Some(i + 1)].into_iter().flatten().filter_map(|j| sorted.get(j)) {
                let other_id = &other.session.session_id;
                if other_id == id {
                    duplicate = true;
                } else {
                    let common = id.chars().zip(other_id.chars()).take_while(|(a, b)| a == b).count();
                    len = len.max(4 * (common / 4 + 1));
                }
            }
            let prefix = short_prefix(id, len);
            let label = if duplicate { format!("{title} ({prefix} · {})", entry.directory) } else { format!("{title} ({prefix})") };
            labels.insert(entry.identity(), label);
        }
    }
    labels
}

pub(super) fn matches_external_query(entry: &ExternalEntry, query: &str) -> bool {
    let session = &entry.session;
    session.title.as_deref().is_some_and(|title| title.to_lowercase().contains(query))
        || session.session_id.to_lowercase().contains(query)
        || entry.backend_name.to_lowercase().contains(query)
        || entry.backend_id.to_lowercase().contains(query)
        || opencode_kit::path::basename(entry.display_directory()).to_lowercase().contains(query)
}
