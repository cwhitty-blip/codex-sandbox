import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

const source = readFileSync(new URL("../assets/app.js", import.meta.url), "utf8");
const statusSource = source.slice(source.indexOf("function estimateStatus("), source.indexOf("\n}", source.indexOf("function estimateStatus(")) + 2);
const next = runInNewContext(statusSource + "\n" + source.slice(source.indexOf("function jobNextStep("), source.indexOf("function renderJobDetail(")) + "\njobNextStep");
const summary = runInNewContext(statusSource + "\n" +
  source.slice(source.indexOf("function renderContractorEstimateStatus("), source.indexOf("\n}", source.indexOf("function renderContractorEstimateStatus(")) + 2) +
  "\nrenderContractorEstimateStatus", {
  escapeHtml: String, renderDocumentOpenAction: () => "", formatDateTime: () => "",
});
const defaults = {canWrite: true, canEmail: true};
assert.equal(next({}, defaults)[2], "schedule-job");
assert.equal(next({jobStatus: "Inspected"}, defaults)[2], "upload-estimate");
assert.equal(next({}, {...defaults, newCustomerDocs: 1})[2], "review-files");
const withEstimate = {...defaults, estimate: {id: "1"}};
assert.equal(next({jobStatus: "Estimate sent", customerUpdateStatus: "accepted"}, withEstimate)[2], "send-email");
assert.equal(next({sharedEstimateIds: ["1"]}, withEstimate)[0], "Waiting on customer");
assert.equal(next({sharedEstimateIds: ["1"]}, {...defaults, estimate: {id: "2"}})[2], "send-email");
assert.equal(next({customerUpdateStatus: "failed"}, defaults)[2], "edit-job");
assert.equal(next({acceptedEstimate: {id: "1"}}, {...defaults, estimate: {id: "1"}, nextAppointment: {}})[2], "complete-job");
assert.equal(next({jobStatus: "Complete"}, defaults)[2], "mark-paid");
assert.equal(next({jobStatus: "Paid"}, defaults)[2], undefined);
assert.equal(next({}, {...defaults, canWrite: false})[2], undefined);
const job = {id: "job", customerEmail: "test@example.invalid", timeline: []};
let response = {error: new Error("Provider rejected the request")};
const send = runInNewContext(source.slice(source.indexOf("async function sendCustomerAccessEmail("), source.indexOf("async function notifyCustomerOfJobUpdate(")) + "\nsendCustomerAccessEmail", {
  requireWorkspaceWriteAccess: () => true, selectedJob: () => job,
  estimateFor: () => withEstimate.estimate, render() {}, showToast() {},
  console: {warn() {}}, edgeFunctionErrorMessage: async (error) => error.message,
  backend: {live: true, client: {functions: {invoke: async (name, {body}) => {
    assert.equal(name, "send-magic-link");
    assert.equal(body.estimateDocumentId, "1");
    return response;
  }}}},
});
await send();
assert.equal(next(job, withEstimate)[2], "send-email");
const current = {id: "1", name: "Estimate", version: 1};
assert.match(summary(job, current), /Not shared yet/);
response = {data: {recordedEstimateId: null}};
await send();
assert.equal(next(job, withEstimate)[2], "send-email");
response = {data: {recordedEstimateId: "1"}};
await send();
assert.equal(next(job, withEstimate)[0], "Waiting on customer");
const reloaded = JSON.parse(JSON.stringify(job));
assert.match(summary(reloaded, current), /Waiting on customer acceptance/);
const replacement = {id: "2", name: "Replacement", version: 2};
assert.match(summary({...reloaded, acceptedEstimate: {id: "1"}}, replacement), /Not shared yet/);
assert.doesNotMatch(summary({...reloaded, estimateDecision: {documentId: "1", status: "changes", notes: "Old note"}}, replacement), /Waiting on customer acceptance|Old note/);
assert.match(summary({...reloaded, acceptedEstimate: {id: "1"}}, current), /Customer accepted/);
assert.match(summary({...reloaded, estimateDecision: {documentId: "1", status: "changes"}}, current), /Customer requested changes/);
assert.match(summary({...reloaded, estimateDecision: {documentId: "1", status: "reject"}}, current), /Customer did not accept/);
console.log("Job next-step state checks passed.");
