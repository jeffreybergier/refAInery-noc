// Older session-list bookmarks used the root fragment instead of a detail URL.
const legacySession = location.hash.slice(1);
if (/^[a-f0-9]{64}$/.test(legacySession)) location.replace(`/sessions/${legacySession}`);
