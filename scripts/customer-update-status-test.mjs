import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../assets/app.js", import.meta.url), "utf8");
const sql = readFileSync(new URL("../supabase/migrations/20261203090000_job_update_status.sql", import.meta.url), "utf8");
const labels = app.match(/const updateLabel = (\{[\s\S]*?\})\[job\.customerUpdateStatus\]/)?.[1];
assert.ok(labels, "Job details must map update statuses to labels");
const renderLabel = runInNewContext("(" + labels + ")");
assert.equal(renderLabel.queued, "Queued");
assert.equal(renderLabel.accepted, "Accepted by email provider");
assert.equal(renderLabel.failed, "Last attempt failed");
assert.equal(renderLabel.unconfirmed, "Provider acceptance unconfirmed");
assert.equal(renderLabel.unavailable, "Status unavailable");
assert.doesNotMatch(Object.values(renderLabel).join(" "), /delivered/i);

// Source contract checks do not exercise PostgreSQL permissions.
assert.match(sql, /processed_at is not null and nullif\(event\.provider_message_id, ''\) is not null\s+then 'accepted'/);
assert.match(sql, /e\.company_id = job\.company_id/);
assert.match(sql, /company_member_can_access_job\(job\.id, job\.company_id\)/);
assert.match(sql, /revoke all .* from public, anon/i);
assert.match(sql, /order by e\.requested_at desc, e\.id desc\s+limit 1/);
console.log("Customer update labels and SQL source contract passed.");
