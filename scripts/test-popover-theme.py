"""macOS integration check. Run with python3 scripts/test-popover-theme.py."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile

source = Path(__file__).resolve().parents[1] / "orca-usage-plugin/src/usage-popover.swift"
# Use the production panel without its stdin loop or an on-screen window.
program = source.read_text().split("let app = NSApplication.shared")[0] + r'''
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
app.finishLaunching()
let view = Popover()
FileHandle.standardInput.readabilityHandler = nil
view.panel.alphaValue = 0
let profile = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORCA_USER_DATA_PATH"]!)
func select(_ id: String) throws {
    let data = try JSONEncoder().encode(["activeProfileId":id])
    try data.write(to: profile.appendingPathComponent("orca-profile-index.json"), options: .atomic)
}
func check(_ expected: NSAppearance.Name, wait: Double = 0.12) {
    RunLoop.main.run(until: Date(timeIntervalSinceNow:wait))
    view.panel.displayIfNeeded()
    let content = view.panel.contentView!
    let actual = content.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua])
    let shade = NSColor(cgColor:content.layer!.backgroundColor!)!.usingColorSpace(.sRGB)!.redComponent
    print(expected.rawValue, actual?.rawValue ?? "nil", shade)
    if actual != expected || (shade < 0.5) != (expected == .darkAqua) { exit(1) }
}
app.appearance = NSAppearance(named: .aqua)
try select("profile-dark")
view.open(at: .zero)
check(.darkAqua)
// A setting change in the same profile, committed while the panel stays open.
var writer: OpaquePointer?
let dbPath = profile.appendingPathComponent("profiles/profile-dark/profile-state.db").path
precondition(sqlite3_open_v2(dbPath, &writer, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
precondition(sqlite3_exec(writer, "UPDATE profile_state_documents SET payload=json_set(payload,'$.theme','light')", nil, nil, nil) == SQLITE_OK)
check(.aqua, wait: 1.5)
sqlite3_close(writer)
view.close()
app.appearance = NSAppearance(named: .darkAqua)
try select("profile-light")
view.open(at: .zero)
check(.aqua)
try select("profile-system")
check(.darkAqua, wait: 1.5)
app.appearance = NSAppearance(named: .aqua)
check(.aqua)
view.close()
for id in ["profile-unknown", "missing", "../invalid", "bad-db"] {
    try select(id)
    view.open(at: .zero)
    check(.aqua)
    view.close()
}
'''
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp).resolve()
    # Like the desktop, keep a writer and its WAL open for the lifetime of the panel.
    profiles = []
    for theme in ("dark", "light", "system", "unknown"):
        folder = root / "profiles" / ("profile-" + theme)
        folder.mkdir(parents=True)
        (folder / "profile-state.db.authority").write_text("sqlite\n")
        db = sqlite3.connect(folder / "profile-state.db")
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT)")
        db.execute("INSERT INTO profile_state_documents VALUES ('settings', ?)", (json.dumps({"theme": theme}),))
        db.commit()
        profiles.append(db)
    bad = root / "profiles/bad-db"
    bad.mkdir()
    (bad / "profile-state.db.authority").write_text("sqlite\n")
    (bad / "profile-state.db").write_bytes(b"invalid")
    (root / "main.swift").write_text(program)
    subprocess.run(["/usr/bin/swiftc", "main.swift", "-o", "test"], cwd=root, check=True)
    env = dict(os.environ, ORCA_USER_DATA_PATH=str(root))
    subprocess.run(["./test"], cwd=root, env=env, check=True, timeout=15)
    for db in profiles:
        db.close()
    assert not (root / "profiles/missing/profile-state.db").exists()
