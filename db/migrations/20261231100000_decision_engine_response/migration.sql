-- The scoring engine's full answer on each decision (Credit Engine handoff §6):
-- HTTP status, the correlation ids sent and returned, and the response body.
ALTER TABLE "DecisionLog" ADD COLUMN "engineResponse" JSONB;
