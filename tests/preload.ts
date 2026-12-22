// Loaded before every test file (bunfig.toml [test].preload). Spawned hsh
// processes inherit it through `...process.env`.
process.env.HSH_KEYCHAIN_BACKEND = "file";
