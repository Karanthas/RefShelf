# Windows v1 test fixtures

The compatibility tests create a temporary SQLite library with the old Store, update it with Rust, then reopen it here. The historical tests retain the original CLI and extraction fixtures for comparison. The Windows build has an explicit file list and never copies this directory.
