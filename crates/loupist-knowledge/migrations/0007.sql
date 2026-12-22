CREATE INDEX world_predecessor ON world_revision(destination, predecessor);
PRAGMA user_version=7;
