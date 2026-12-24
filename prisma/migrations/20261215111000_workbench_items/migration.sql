CREATE TABLE "workbench_items" (
  "id" TEXT PRIMARY KEY,
  "creatorId" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('PROJECT', 'AI')),
  "title" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'TODO' CHECK ("status" IN ('TODO', 'ACTIVE', 'BLOCKED', 'DONE')),
  "note" TEXT NOT NULL DEFAULT '',
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "workbench_items_creatorId_updatedAt_idx" ON "workbench_items" ("creatorId", "updatedAt");
CREATE INDEX "workbench_items_kind_status_idx" ON "workbench_items" ("kind", "status");
