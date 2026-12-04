import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../assets/app.js", import.meta.url), "utf8");
function section(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first);
  return source.slice(first, last);
}
const fields = {
  jobName: "Synthetic job", customerName: "Test Customer", customerEmail: "test@example.invalid",
  projectedDate: "2027-01-12", scheduledTime: "09:00", estimatedHours: "2", jobStatus: "Scheduled",
};
const estimate = { id: "estimate-test", name: "estimate.pdf", version: 1 };
const requests = [];
const state = { jobs: [] };
const portalMode = { active: false, token: "synthetic-token" };
const backend = { live: false, client: { functions: { invoke: async (name, { body }) => {
  assert.equal(name, "customer-portal");
  requests.push(body);
  return { data: { job: { documents: [{ name: body.fileName, uploadedBy: "Customer" }] } } };
} } } };
const context = {
  state, backend, portalMode, demoMode: () => false, document: { querySelectorAll: () => [] },
  els: new Proxy({}, { get: (_, field) => ({ value: fields[field] || "", checked: false }) }),
  createId: () => "synthetic-job", requireWorkspaceWriteAccess: () => true, activeTradeCodes: () => ["general"],
  zonedDateTimeToUtc: (date, time) => new Date(date + "T" + time + ":00-06:00"),
  formatScheduleDateTime: (value) => value, render() {}, showToast() {}, activatePortalAccess() {},
  customerJob: () => state.jobs[0], estimateFor: () => estimate,
  loadCustomerPortal: async (token, body) => requests.push({ token, ...body }),
  fileToBase64: async () => "iVBORw0KGgo=", activateCustomerPortalView() {}, applyPortalCompany() {},
  applyPortalJob: (job) => { state.jobs[0].documents = job.documents; },
};
await runInNewContext([
  section("function customerVisibleJobChanges(", "async function sendCustomerAccessEmail("),
  section("async function notifyCustomerOfJobUpdate(", "function activatePortalAccess("),
  section("async function uploadPortalDocument(", "async function uploadPortalDocuments("),
  section("function viewEstimate(", "function openEstimateChangesDialog("),
  `(async () => {
    const saved = await saveJobFromForm();
    await notifyCustomerOfJobUpdate(saved.jobId, "Saved", saved.customerChanges);
    portalMode.active = true;
    await acceptEstimate("estimate-test");
    viewEstimate("estimate-test");
    await acceptEstimate("estimate-test");
    await uploadPortalDocument({name: "mock.png", type: "image/png", size: 8}, "Customer Upload");
  })()`,
].join("\n"), context);
const [job] = state.jobs;
assert.equal(job.scheduledStart, "2027-01-12T15:00:00.000Z");
assert.equal(job.scheduledEnd, "2027-01-12T17:00:00.000Z");
assert.equal(job.customerUpdateStatus, "queued");
assert.equal(requests.length, 2, "An unviewed estimate must not trigger an approval request");
assert.equal(requests[0].decision, "accept");
assert.equal(requests[0].documentId, "estimate-test");
assert.equal(requests[1].action, "upload");
assert.equal(requests[1].token, "synthetic-token");
assert.equal(job.documents[0].name, "mock.png");
console.log("Synthetic frontend workflow passed (stubbed backend; no email sent).");
