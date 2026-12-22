-- Record which partner each credit decision was for, so a disco or
-- aggregator can see its own credit requests and approval rate.
--
-- Existing rows are left as they are: DecisionLog is append-only (spec §10),
-- so they are not backfilled. GET /api/transactions/summary finds the partner
-- of an older approved decision through the transaction it produced.
ALTER TABLE "DecisionLog" ADD COLUMN "discoAdminId" INTEGER;
ALTER TABLE "DecisionLog" ADD COLUMN "aggregatorId" INTEGER;

CREATE INDEX "DecisionLog_timestampUtc_idx" ON "DecisionLog"("timestampUtc");
CREATE INDEX "DecisionLog_discoAdminId_timestampUtc_idx" ON "DecisionLog"("discoAdminId", "timestampUtc");
CREATE INDEX "DecisionLog_aggregatorId_timestampUtc_idx" ON "DecisionLog"("aggregatorId", "timestampUtc");
