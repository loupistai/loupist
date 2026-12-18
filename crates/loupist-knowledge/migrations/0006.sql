CREATE TABLE revision_access (
  destination TEXT NOT NULL,
  seq INTEGER NOT NULL,
  source_checksum TEXT NOT NULL,
  projection_checksum TEXT NOT NULL,
  policy_version INTEGER NOT NULL CHECK(policy_version=1),
  audience TEXT NOT NULL CHECK(audience IN ('public','desktop','project')),
  reviewable INTEGER NOT NULL CHECK(reviewable IN (0,1) AND (reviewable=0 OR audience='desktop')),
  payload TEXT NOT NULL,
  PRIMARY KEY(destination,seq),
  FOREIGN KEY(destination,seq) REFERENCES world_revision
) STRICT;
PRAGMA user_version = 6;
