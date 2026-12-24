// Email-processing replacement for Code.gs in the existing Deals-Aholic Apps Script project.
// EMAIL ONLY: no VIP, PayPal, newsletter, Facebook, Instagram, Telegram, Walmart, Admin or app logic.
// Feature gate defaults OFF: nothing runs until EMAIL_PROCESSOR_ENABLED='true' is set manually
// after the Netlify side is deployed and EMAIL_IMPORT_TOKEN (32+ chars) is configured on both sides.
// Complete email bodies are sent untruncated; one email at a time; server batches 50 products;
// messages stay unread until the server receipt is verified balanced.
//
// Round-5 hardening: the active job persists phase/attempts/last-check/next-poll/
// checkpoint so a crash or a fresh running receipt never causes an intake resend
// or a duplicate background post; stuck and terminal-but-unverified jobs are
// bounded (attempts + deadline + backoff) and end in Review, unread, recorded
// so they are not rediscovered, unblocking the FIFO queue. A single deduped
// one-off continuation trigger (never created while the gate is off) polls only
// when due instead of waiting for the hourly trigger.
var EMAIL_IMPORT_BASE_ = 'https://deals-aholic.com/api';
var EMAIL_IMPORT_MAX_PER_RUN_ = 4;
var EMAIL_IMPORT_QUEUE_MAX_ = 40;
var EMAIL_IMPORT_ACTIVE_ = 'EMAIL_IMPORT_ACTIVE_JOB';
var EMAIL_IMPORT_QUEUE_ = 'EMAIL_IMPORT_QUEUED';
var EMAIL_IMPORT_LABEL_QUEUED_ = 'Deals-Aholic/Queued';
var EMAIL_IMPORT_LABEL_DONE_ = 'Deals-Aholic/Processed';
var EMAIL_IMPORT_LABEL_REVIEW_ = 'Deals-Aholic/Review';
var EMAIL_IMPORT_FP_PREFIX_ = 'EMAIL_OFFER_';
var EMAIL_IMPORT_FP_LIMIT_ = 4500;
var EMAIL_IMPORT_PAGE_SIZE_ = 50;
var EMAIL_IMPORT_MAX_PAGES_ = 10; // up to 500 threads scanned per run; remainder stays unread for later runs
var EMAIL_IMPORT_REVIEWED_ = 'EMAIL_IMPORT_REVIEWED_IDS';
var EMAIL_IMPORT_CONTINUATION_HANDLER_ = 'processUnreadDealEmailsContinuation';
// Bounded stuck-job policy. A 500-product email is 10 server batches that
// self-continue, so these bounds are generous; checkpoint progress extends
// the deadline (to an absolute cap) because a progressing job is not stuck.
var EMAIL_IMPORT_MAX_START_ATTEMPTS_ = 8;    // initial background post + resumes
var EMAIL_IMPORT_MAX_POLL_ATTEMPTS_ = 16;    // status checks without checkpoint progress
var EMAIL_IMPORT_MAX_ERROR_ATTEMPTS_ = 6;    // transient/permanent request failures
var EMAIL_IMPORT_MAX_CONFIRM_ATTEMPTS_ = 3;  // terminal-but-unverified confirmations
var EMAIL_IMPORT_JOB_DEADLINE_MS_ = 6 * 60 * 60 * 1000;
var EMAIL_IMPORT_JOB_ABSOLUTE_MS_ = 24 * 60 * 60 * 1000;
var EMAIL_IMPORT_STALE_MS_ = 15 * 60 * 1000; // receipt/start older than this may be resumed
var EMAIL_IMPORT_POLL_BASE_MS_ = 5 * 60 * 1000;
var EMAIL_IMPORT_POLL_MAX_MS_ = 30 * 60 * 1000;
var EMAIL_IMPORT_CONTINUATION_MIN_MS_ = 60 * 1000;
var EMAIL_IMPORT_CONTINUATION_MAX_MS_ = 60 * 60 * 1000;
// Apps Script property values are capped (~9 KB); keep serialized state under it.
var EMAIL_IMPORT_REVIEWED_MAX_BYTES_ = 8000;
var EMAIL_IMPORT_QUEUE_MAX_BYTES_ = 8500;
var EMAIL_IMPORT_SUBJECT_MAX_ = 120;

function processUnreadDealEmails() {
  if (PropertiesService.getScriptProperties().getProperty('EMAIL_PROCESSOR_ENABLED') !== 'true') return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    var props = PropertiesService.getScriptProperties();
    var active = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
    var queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
    // A job whose terminal outcome was already persisted (crash during
    // finalize) is cleaned up locally: no Netlify, no double mark-read.
    if (active && (active.phase === 'finalized' || active.phase === 'terminal-review')) {
      emailFinalizeJob_(active, null, active.phase === 'finalized' ? 'verified' : 'review');
      active = null;
      queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
    }
    // Token preflight before discovery whenever Netlify work is already
    // known: a missing/short token must not burn a Gmail scan or start a
    // job that can only 401. With no known work, discovery still runs so
    // duplicate-only / non-deal mail (local, zero Netlify) is handled; any
    // deal it queues simply waits, unread, until the token is fixed.
    if ((active || queued.length) && !emailTokenValid_(props)) {
      Logger.log('EMAIL_IMPORT_TOKEN missing or shorter than 32 chars; email import paused, mail left unread.');
      return;
    }
    if (!active && queued.length < EMAIL_IMPORT_QUEUE_MAX_) emailDiscoverEmails_(queued);
    queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
    if (!active && !queued.length) { emailDeleteContinuationTriggers_(); return; } // zero Netlify requests for an empty deal queue
    if (!emailTokenValid_(props)) return; // queued deal waits for a valid token; no Netlify, no continuation spin

    var processed = 0, rediscovered = false;
    while (processed < EMAIL_IMPORT_MAX_PER_RUN_) {
      active = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
      queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
      if (active) {
        var result = emailAdvanceJob_(active);
        if (!result.complete) { emailScheduleContinuation_(result.nextPollAt); return; }
        emailFinalizeJob_(active, result.receipt, result.outcome);
        processed++;
        continue;
      }
      if (!queued.length) {
        // Queue drained mid-run: discover once more so newly arrived mail
        // is not stranded until the next hourly/continuation run.
        if (!rediscovered) { rediscovered = true; emailDiscoverEmails_([]); continue; }
        emailDeleteContinuationTriggers_();
        return;
      }
      var next = emailChooseNext_(queued);
      if (!next) { emailDeleteContinuationTriggers_(); return; }
      var now = Date.now();
      active = {id:next.id,threadId:next.threadId,subject:emailTrimText_(next.subject,EMAIL_IMPORT_SUBJECT_MAX_),
        sender:emailTrimText_(next.sender,EMAIL_IMPORT_SUBJECT_MAX_),receivedAt:next.receivedAt,
        jobId:emailSha256_(next.id),phase:'new',createdAt:now,updatedAt:now,
        deadlineAt:now+EMAIL_IMPORT_JOB_DEADLINE_MS_,checkpoint:0,
        startAttempts:0,pollAttempts:0,errorAttempts:0,confirmAttempts:0,intakeAttempts:0,intakeResets:0,
        lastCheckAt:null,nextPollAt:null,lastStartAt:null,intakeAttemptedAt:null,
        lastReceiptState:null,lastReceiptUpdatedAt:null,lastError:null};
      // Persist before any request so timeout/retry resumes the same durable job.
      emailSaveActive_(active);
      var started = emailAdvanceJob_(active);
      // Starting-path completion (duplicate-only, permanent intake failure)
      // is finalized immediately, never left for the next run.
      if (started.complete) { emailFinalizeJob_(active, started.receipt, started.outcome); processed++; continue; }
      emailScheduleContinuation_(started.nextPollAt);
      return; // never start a second email while this one is unfinished
    }
    // Per-run completion cap reached with work remaining: continue shortly.
    active = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
    queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
    if (active || queued.length) emailScheduleContinuation_(Date.now() + 2 * 60 * 1000);
    else emailDeleteContinuationTriggers_();
  } finally { lock.releaseLock(); }
}

// One-off continuation entry point. It deletes its own trigger(s) first, then
// runs the normal gated pipeline, which schedules at most one new continuation
// if work remains. With the gate off it cleans up and does nothing else.
function processUnreadDealEmailsContinuation() {
  emailDeleteContinuationTriggers_();
  processUnreadDealEmails();
}

function emailDeleteContinuationTriggers_() {
  if (typeof ScriptApp === 'undefined') return;
  ScriptApp.getProjectTriggers().forEach(function(t){
    if (t.getHandlerFunction() === EMAIL_IMPORT_CONTINUATION_HANDLER_) ScriptApp.deleteTrigger(t);
  });
}

// Schedule exactly one one-off continuation, deduped against any existing
// continuation trigger (extras are deleted). Respects the feature gate and
// clamps the delay to [1 min, 60 min] so polling is always bounded.
function emailScheduleContinuation_(nextPollAt) {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('EMAIL_PROCESSOR_ENABLED') !== 'true') return false;
  if (typeof ScriptApp === 'undefined') return false;
  var existing = ScriptApp.getProjectTriggers().filter(function(t){
    return t.getHandlerFunction() === EMAIL_IMPORT_CONTINUATION_HANDLER_;
  });
  if (existing.length) {
    existing.slice(1).forEach(function(t){ ScriptApp.deleteTrigger(t); });
    return false; // already scheduled once; never stack continuations
  }
  var delay = nextPollAt ? Number(nextPollAt) - Date.now() : EMAIL_IMPORT_POLL_BASE_MS_;
  if (!isFinite(delay)) delay = EMAIL_IMPORT_POLL_BASE_MS_;
  delay = Math.min(Math.max(delay, EMAIL_IMPORT_CONTINUATION_MIN_MS_), EMAIL_IMPORT_CONTINUATION_MAX_MS_);
  ScriptApp.newTrigger(EMAIL_IMPORT_CONTINUATION_HANDLER_).timeBased().after(delay).create();
  return true;
}

function emailTokenValid_(props) {
  var token = props.getProperty('EMAIL_IMPORT_TOKEN');
  return typeof token === 'string' && token.length >= 32;
}

function emailTrimText_(value, max) {
  var text = String(value || '');
  return text.length > max ? text.slice(0, max) : text;
}

function emailSaveActive_(active) {
  active.updatedAt = Date.now();
  if (active.subject) active.subject = emailTrimText_(active.subject, EMAIL_IMPORT_SUBJECT_MAX_);
  if (active.lastError && active.lastError.message) active.lastError.message = emailTrimText_(active.lastError.message, 200);
  PropertiesService.getScriptProperties().setProperty(EMAIL_IMPORT_ACTIVE_, JSON.stringify(active));
}

// Queue subjects/senders are trimmed, and the serialized queue is kept under
// the property-size cap by progressively shortening subjects (never by
// dropping queued deals).
function emailSaveQueue_(queued) {
  var props = PropertiesService.getScriptProperties();
  queued.forEach(function(q){
    q.subject = emailTrimText_(q.subject, EMAIL_IMPORT_SUBJECT_MAX_);
    q.sender = emailTrimText_(q.sender, EMAIL_IMPORT_SUBJECT_MAX_);
  });
  var serialized = JSON.stringify(queued);
  [60, 30, 0].forEach(function(max){
    if (serialized.length <= EMAIL_IMPORT_QUEUE_MAX_BYTES_) return;
    queued.forEach(function(q){ q.subject = emailTrimText_(q.subject, max); });
    serialized = JSON.stringify(queued);
  });
  props.setProperty(EMAIL_IMPORT_QUEUE_, serialized);
  return queued;
}

// Reviewed (needs-review / non-deal / terminal-review) ids, trimmed oldest
// first by serialized size, not just by count.
function emailSaveReviewed_(reviewed) {
  var trimmed = reviewed.slice(-500);
  while (trimmed.length && JSON.stringify(trimmed).length > EMAIL_IMPORT_REVIEWED_MAX_BYTES_) trimmed.shift();
  PropertiesService.getScriptProperties().setProperty(EMAIL_IMPORT_REVIEWED_, JSON.stringify(trimmed));
  return trimmed;
}

function emailRecordReviewed_(id) {
  var props = PropertiesService.getScriptProperties();
  var reviewed = emailReadJson_(props.getProperty(EMAIL_IMPORT_REVIEWED_)) || [];
  if (reviewed.indexOf(id) < 0) reviewed.push(id);
  emailSaveReviewed_(reviewed);
}

function emailDiscoverEmails_(queued) {
  var props = PropertiesService.getScriptProperties();
  if (queued.length >= EMAIL_IMPORT_QUEUE_MAX_) return; // queue full: skip discovery entirely
  var existing = {};
  queued.forEach(function(q){ existing[q.id]=true; });
  var active = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
  if (active && active.id) existing[active.id]=true;
  var reviewed = emailReadJson_(props.getProperty(EMAIL_IMPORT_REVIEWED_)) || [];
  var reviewedSet = {}; reviewed.forEach(function(id){ reviewedSet[id]=true; });
  var doneLabel = emailLabel_(EMAIL_IMPORT_LABEL_DONE_);
  var queueLabel = emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_);
  var reviewLabel = emailLabel_(EMAIL_IMPORT_LABEL_REVIEW_);
  // Explicitly target UNREAD messages anywhere except spam/trash. No label
  // exclusions: a new unread message inside a previously processed/reviewed
  // thread must still be discovered; eligibility is decided per message.
  var query = 'is:unread in:anywhere -in:spam -in:trash newer_than:45d';
  var offset = 0;
  for (var page = 0; page < EMAIL_IMPORT_MAX_PAGES_; page++) {
    var remaining = EMAIL_IMPORT_QUEUE_MAX_ - queued.length;
    if (remaining <= 0) break;
    // Limit the scan to the slots actually available.
    var pageSize = Math.min(EMAIL_IMPORT_PAGE_SIZE_, remaining);
    var threads = GmailApp.search(query, offset, pageSize);
    offset += threads.length;
    if (!threads.length) break;
    threads.forEach(function(thread){
      thread.getMessages().forEach(function(message){
        if (queued.length >= EMAIL_IMPORT_QUEUE_MAX_) return;
        var id = message.getId();
        if (!message.isUnread() || existing[id] || reviewedSet[id]) return;
        var sender = emailAddress_(message.getFrom());
        var content = {htmlBody:message.getBody()||'',textBody:message.getPlainBody()||'',subject:message.getSubject()||''};
        if (!/(amazon|deal|coupon|promo|discount|sale)/i.test(content.subject+' '+content.textBody)) {
          // Not a deal email: label for review, leave UNREAD, and remember the
          // message id so it is not rescanned every run. A later deal message
          // in the same thread has a different id and is still discovered.
          emailAddLabel_(thread, reviewLabel, EMAIL_IMPORT_LABEL_REVIEW_);
          reviewed.push(id); reviewedSet[id]=true;
          return;
        }
        var filtered = emailFilterKnownOffers_(content.textBody,content.htmlBody,props);
        if (!filtered.hasUnique) {
          if (message.isUnread()) message.markRead();
          if (!thread.getMessages().some(function(m){return m.isUnread();})) emailAddLabel_(thread, doneLabel, EMAIL_IMPORT_LABEL_DONE_);
          return;
        }
        queued.push({id:id,threadId:thread.getId(),subject:emailTrimText_(content.subject,EMAIL_IMPORT_SUBJECT_MAX_),
          sender:emailTrimText_(sender,EMAIL_IMPORT_SUBJECT_MAX_),receivedAt:message.getDate().getTime(),state:'queued'});
        existing[id]=true; emailAddLabel_(thread, queueLabel, EMAIL_IMPORT_LABEL_QUEUED_);
      });
    });
    // Persist after every page so a timeout cannot lose discovered mail.
    emailSaveQueue_(queued);
    reviewed = emailSaveReviewed_(reviewed);
    if (threads.length < pageSize) break;
  }
  emailSaveReviewed_(reviewed);
  emailSaveQueue_(queued);
}

function emailFilterKnownOffers_(text,html,props) {
  var source = String(text||'');
  var blocks = source.split(/(?=^\s*#\s*\d+\b)/m);
  if (!/^\s*#\s*\d+\b/m.test(source)) return {hasUnique:source.trim().length>0,text:source,changed:false};
  var kept=[],changed=false;
  blocks.forEach(function(block){
    if (!/^\s*#\s*\d+\b/m.test(block)) { if(block.trim())kept.push(block); return; }
    var key=emailFingerprintFromText_(block);
    if (key && props.getProperty(EMAIL_IMPORT_FP_PREFIX_+emailSha256_(key))) { changed=true; return; }
    kept.push(block);
  });
  var out=kept.join('\n').trim();
  return {hasUnique:out.length>0,text:out,changed:changed};
}

function emailPriceFromText_(text) {
  var source = String(text || '');
  var m = source.match(/(?:deal|final|sale|discount|after the discount)\s*price\s*[:：]?\s*\$?([\d,]+(?:\.\d{1,2})?)/i)
    || source.match(/\$?([\d,]+(?:\.\d{1,2})?)\s*\(\s*reg\.?/i)
    || source.match(/(?:^|\n)\s*price\s*[:：]\s*\$?([\d,]+(?:\.\d{1,2})?)/i);
  if (!m) return '';
  var n = Number(String(m[1]).replace(/,/g, ''));
  return isFinite(n) && n > 0 ? n.toFixed(2) : '';
}

function emailFingerprintFromText_(text) {
  var url=String(text).match(/https?:\/\/[^\s<>"']+/i);
  var code=String(text).match(/(?:promo|coupon|discount)?\s*code\s*[:：]?\s*([A-Z0-9][A-Z0-9-]{3,19})/i);
  if(!url||!code)return '';
  var asin=url[0].match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  if(!asin)return '';
  // Price is part of offer identity: same ASIN+code at a different price is
  // a legitimate updated offer, not a duplicate. Format matches the server
  // dedupe keys (getDedupKeys / offerKey) exactly.
  var price=emailPriceFromText_(text);
  return 'asin:'+asin[1].toUpperCase()+'|code:'+code[1].toUpperCase()+(price?'|price:'+price:'');
}

function emailChooseNext_(queue) {
  // Strict FIFO by received time; the active email is never preempted.
  return queue.filter(function(q){return q.state==='queued';}).sort(function(a,b){
    return a.receivedAt-b.receivedAt||a.id.localeCompare(b.id);
  })[0]||null;
}

function emailBackoffMs_(attempt, base, max) {
  var shift = Math.min(Math.max(Number(attempt) || 0, 0), 4);
  return Math.min(base * Math.pow(2, shift), max);
}

function emailNormalizeActive_(active) {
  var now = Date.now();
  // Legacy active jobs (pre-round-5) have no phase: they may already have an
  // intake payload / background job, so resume via status, never blind resend.
  if (!active.phase) active.phase = 'started';
  if (!active.createdAt) active.createdAt = now;
  if (!active.deadlineAt) active.deadlineAt = active.createdAt + EMAIL_IMPORT_JOB_DEADLINE_MS_;
  ['startAttempts','pollAttempts','errorAttempts','confirmAttempts','intakeAttempts','intakeResets','checkpoint']
    .forEach(function(k){ if (typeof active[k] !== 'number') active[k] = 0; });
  return active;
}

function emailWaitResult_(active) {
  return {complete:false, receipt:null, nextPollAt:active.nextPollAt || (Date.now() + EMAIL_IMPORT_POLL_BASE_MS_)};
}

function emailReviewResult_(active, reason) {
  active.terminalReason = emailTrimText_(reason, 200);
  return {complete:true, outcome:'review', receipt:{state:'needs-review', reason:active.terminalReason}};
}

// Classify request failures. 400/413/422 are permanent for this email (e.g.
// payload too large) and go straight to Review so the queue unblocks.
// 401/403 are permanent for the configuration, not the email: back off long
// and cap attempts so a fixed token can still recover the job before the
// deadline. Everything else (408/429/5xx/network) is transient with backoff.
function emailHandleRequestError_(active, error, stage) {
  var code = error && typeof error.httpCode === 'number' ? error.httpCode : null;
  active.lastError = {stage:stage, code:code, at:Date.now(),
    message:emailTrimText_(error && error.message ? error.message : String(error), 200)};
  if (code === 400 || code === 413 || code === 422) {
    emailSaveActive_(active);
    return emailReviewResult_(active, 'permanent HTTP ' + code + ' at ' + stage);
  }
  active.errorAttempts++;
  if (active.errorAttempts >= EMAIL_IMPORT_MAX_ERROR_ATTEMPTS_ || Date.now() >= active.deadlineAt) {
    emailSaveActive_(active);
    return emailReviewResult_(active, 'request failures exhausted at ' + stage + ' (' + (code || 'network') + ')');
  }
  var base = (code === 401 || code === 403) ? 30 * 60 * 1000 : EMAIL_IMPORT_POLL_BASE_MS_;
  active.nextPollAt = Date.now() + emailBackoffMs_(active.errorAttempts - 1, base, EMAIL_IMPORT_CONTINUATION_MAX_MS_);
  emailSaveActive_(active);
  return emailWaitResult_(active);
}

// Post the background starter exactly once per call. Phase/attempts are
// persisted BEFORE the request, so a crash after the server accepts it
// resumes via status instead of re-posting.
function emailPostBackground_(active) {
  if (active.startAttempts >= EMAIL_IMPORT_MAX_START_ATTEMPTS_) {
    return emailReviewResult_(active, 'background start attempts exhausted');
  }
  active.startAttempts++;
  active.phase = 'started';
  active.lastStartAt = Date.now();
  active.nextPollAt = Date.now() + EMAIL_IMPORT_POLL_BASE_MS_;
  emailSaveActive_(active);
  try {
    emailRequest_('/submit-email-deal-background?job='+encodeURIComponent(active.jobId),'post',{});
  } catch (e) {
    return emailHandleRequestError_(active, e, 'background');
  }
  emailSaveActive_(active);
  return emailWaitResult_(active);
}

// Starting path: brand-new jobs skip the initial status request entirely
// (phase new -> intake-stored -> started). Intake is never resent after a
// crash: intakeAttemptedAt is persisted before the request and cleared only
// on a definitive failure, so an attempted-but-unconfirmed intake is treated
// as stored (the server intake is idempotent, and a missing-payload receipt
// triggers one bounded intake reset in the status path).
function emailStartJob_(active) {
  if (active.phase === 'intake-stored' || active.intakeAttemptedAt) {
    active.phase = 'intake-stored';
    emailSaveActive_(active);
    return emailPostBackground_(active);
  }
  var payload;
  try { payload = emailLoadPayload_(active); }
  catch (e) {
    if (String(e.message).indexOf('became duplicate') >= 0) return {complete:true, outcome:'verified', receipt:{duplicateOnly:true}};
    if (/disappeared/.test(String(e.message))) return emailReviewResult_(active, String(e.message));
    return emailHandleRequestError_(active, e, 'load-payload');
  }
  // Background-function payloads are capped at 256 KB on Netlify, far
  // below a complete seller email. Send the complete email to the
  // synchronous intake endpoint first (6 MB limit; stored durably),
  // then invoke the background function with an empty body.
  active.intakeAttempts++;
  active.intakeAttemptedAt = Date.now();
  emailSaveActive_(active);
  try {
    emailRequest_('/email-import-intake?job='+encodeURIComponent(active.jobId),'post',payload);
  } catch (e) {
    active.intakeAttemptedAt = null; // definitive failure: a later retry may resend
    return emailHandleRequestError_(active, e, 'intake');
  }
  active.phase = 'intake-stored';
  emailSaveActive_(active);
  return emailPostBackground_(active);
}

function emailAdvanceJob_(active) {
  emailNormalizeActive_(active);
  if (active.phase === 'finalized') return {complete:true, outcome:'verified', receipt:{completionVerified:true}};
  if (active.phase === 'terminal-review') return {complete:true, outcome:'review', receipt:{state:'needs-review'}};
  // Error backoff applies to the starting path too: a failed intake must
  // not be retried before nextPollAt just because the phase is still 'new'.
  if (active.lastError && active.nextPollAt && Date.now() < active.nextPollAt) return emailWaitResult_(active);
  if (active.phase === 'new' || active.phase === 'intake-stored') return emailStartJob_(active);

  var now = Date.now();
  // Not due yet: zero Netlify requests this run; the continuation (or the
  // hourly trigger) polls when nextPollAt arrives.
  if (active.nextPollAt && now < active.nextPollAt && now < active.deadlineAt) return emailWaitResult_(active);

  var status;
  try {
    status = emailRequest_('/email-import-status?job='+encodeURIComponent(active.jobId),'get',null);
  } catch (e) {
    return emailHandleRequestError_(active, e, 'status');
  }
  now = Date.now();
  active.lastCheckAt = now;
  active.lastReceiptState = status && status.state ? status.state : 'unknown';
  var receiptUpdatedAt = status ? Date.parse(status.updatedAt || status.finishedAt || status.startedAt || '') : NaN;
  active.lastReceiptUpdatedAt = isFinite(receiptUpdatedAt) ? receiptUpdatedAt : null;
  var checkpoint = status && typeof status.checkpoint === 'number' ? status.checkpoint : active.checkpoint;
  var progressed = checkpoint > active.checkpoint;
  if (progressed) {
    active.checkpoint = checkpoint;
    active.pollAttempts = 0;
    active.errorAttempts = 0;
    // Progress is not stuck: extend the deadline, to an absolute cap.
    active.deadlineAt = Math.min(Math.max(active.deadlineAt, now + 60 * 60 * 1000),
      active.createdAt + EMAIL_IMPORT_JOB_ABSOLUTE_MS_);
  }
  emailSaveActive_(active);

  // Verified completion is the only path that may mark mail read, and the
  // receipt must be balanced with at least one extracted product.
  if (status && status.state === 'completed' && status.completionVerified === true && emailReceiptBalanced_(status)) {
    return {complete:true, outcome:'verified', receipt:status};
  }
  if (status && status.state === 'needs-review') {
    return {complete:true, outcome:'review', receipt:status};
  }
  // Terminal but unverified (completed without verification, unbalanced,
  // failed>0, or extracted=0): confirm a bounded number of times, then
  // Review + unread + unblock. Never mark read on an unverified receipt.
  if (status && status.state === 'completed') {
    active.confirmAttempts++;
    active.phase = 'confirming-terminal';
    if (active.confirmAttempts >= EMAIL_IMPORT_MAX_CONFIRM_ATTEMPTS_ || now >= active.deadlineAt) {
      emailSaveActive_(active);
      return emailReviewResult_(active, 'terminal receipt never verified');
    }
    active.nextPollAt = now + emailBackoffMs_(active.confirmAttempts - 1, 2 * 60 * 1000, 10 * 60 * 1000);
    emailSaveActive_(active);
    return emailWaitResult_(active);
  }

  if (!progressed) active.pollAttempts++;
  var stuck = now >= active.deadlineAt || active.pollAttempts >= EMAIL_IMPORT_MAX_POLL_ATTEMPTS_;
  var lastStartFresh = active.lastStartAt && (now - active.lastStartAt) < EMAIL_IMPORT_STALE_MS_;
  var receiptFresh = active.lastReceiptUpdatedAt && (now - active.lastReceiptUpdatedAt) < EMAIL_IMPORT_STALE_MS_;

  if (status && (status.state === 'running' || status.state === 'queued')) {
    if (stuck) { emailSaveActive_(active); return emailReviewResult_(active, 'stuck in ' + status.state); }
    // Fresh running/queued receipt: status only, never re-post background.
    if (receiptFresh || progressed || lastStartFresh) {
      active.phase = 'running';
      active.nextPollAt = now + emailBackoffMs_(active.pollAttempts, EMAIL_IMPORT_POLL_BASE_MS_, EMAIL_IMPORT_POLL_MAX_MS_);
      emailSaveActive_(active);
      return emailWaitResult_(active);
    }
    // Stale receipt: one bounded resume post.
    return emailPostBackground_(active);
  }

  if (status && status.state === 'retrying') {
    // Intake payload never landed (crash window): bounded intake reset.
    if (/payload missing|No email content/i.test(String(status.lastError || '')) && active.intakeResets < 2) {
      active.intakeResets++;
      active.phase = 'new';
      active.intakeAttemptedAt = null;
      active.pollAttempts = 0;
      emailSaveActive_(active);
      return emailStartJob_(active);
    }
    if (stuck) { emailSaveActive_(active); return emailReviewResult_(active, 'stuck retrying'); }
    // A retrying receipt older than our last start means the resume may
    // still be landing; wait out the stale window before re-posting.
    if (lastStartFresh && (!active.lastReceiptUpdatedAt || active.lastReceiptUpdatedAt <= active.lastStartAt)) {
      active.nextPollAt = active.lastStartAt + EMAIL_IMPORT_STALE_MS_;
      emailSaveActive_(active);
      return emailWaitResult_(active);
    }
    return emailPostBackground_(active);
  }

  // Unknown (or unrecognized) receipt: the background job never landed or
  // its receipt is gone. Resume with one bounded background post, but only
  // after the stale window so an in-flight start is not duplicated.
  if (stuck) { emailSaveActive_(active); return emailReviewResult_(active, 'no receipt before deadline'); }
  if (lastStartFresh) {
    active.nextPollAt = active.lastStartAt + EMAIL_IMPORT_STALE_MS_;
    emailSaveActive_(active);
    return emailWaitResult_(active);
  }
  return emailPostBackground_(active);
}

function emailLoadPayload_(active) {
  var thread=GmailApp.getThreadById(active.threadId);
  if(!thread)throw new Error('Queued Gmail thread disappeared: '+active.threadId);
  var message=thread.getMessages().filter(function(m){return m.getId()===active.id;})[0];
  if(!message)throw new Error('Queued Gmail message disappeared: '+active.id);
  var content={htmlBody:message.getBody()||'',textBody:message.getPlainBody()||'',subject:message.getSubject()||''};
  var filtered=emailFilterKnownOffers_(content.textBody,content.htmlBody,PropertiesService.getScriptProperties());
  if(!filtered.hasUnique)throw new Error('Queued email became duplicate before its job started');
  // Send the COMPLETE original html+text untruncated so product images, HTML,
  // prices and promo codes are preserved; the server dedupes per product.
  return content;
}

function emailReceiptBalanced_(r) {
  var s=(r && r.summary) || {};
  var parts=[s.extracted,s.saved,s.duplicates,s.rejected,s.blocked,s.failed].map(Number);
  if (parts.some(function(n){ return !isFinite(n) || n < 0; })) return false;
  // extracted must be > 0: an empty receipt is never a verified completion.
  return parts[0] > 0 && parts[0] === parts[1]+parts[2]+parts[3]+parts[4]+parts[5] && parts[5] === 0;
}

function emailThreadHasLabel_(thread, name) {
  if (!thread.getLabels) return null; // unknown
  return thread.getLabels().some(function(l){ return l.getName() === name; });
}
function emailAddLabel_(thread, label, name) {
  if (emailThreadHasLabel_(thread, name) !== true) thread.addLabel(label);
}
function emailRemoveLabel_(thread, label, name) {
  if (emailThreadHasLabel_(thread, name) !== false) thread.removeLabel(label);
}

// Finalize is idempotent and crash-safe: the terminal phase (and, for
// Review, the reviewed-id record) is persisted before any Gmail mutation,
// mark-read only happens for verified/duplicate-only outcomes and only if
// the message is still unread, and Review outcomes stay (or become) unread.
function emailFinalizeJob_(active, receipt, outcome) {
  var props=PropertiesService.getScriptProperties();
  if (!outcome) {
    outcome = (receipt && (receipt.duplicateOnly===true ||
      (receipt.completionVerified===true && emailReceiptBalanced_(receipt)))) ? 'verified' : 'review';
  }
  if (outcome === 'review') emailRecordReviewed_(active.id); // prevent rediscovery loop
  active.phase = outcome === 'verified' ? 'finalized' : 'terminal-review';
  active.terminalAt = active.terminalAt || Date.now();
  emailSaveActive_(active);
  if (outcome === 'verified') emailRememberFingerprints_((receipt && receipt.outcomes) || [], props);

  var thread=GmailApp.getThreadById(active.threadId);
  if (thread) {
    var message=thread.getMessages().filter(function(m){return m.getId()===active.id;})[0];
    if (outcome === 'verified') {
      if (message && message.isUnread()) message.markRead();
      if (!thread.getMessages().some(function(m){return m.isUnread();})) {
        emailRemoveLabel_(thread, emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_), EMAIL_IMPORT_LABEL_QUEUED_);
        emailAddLabel_(thread, emailLabel_(EMAIL_IMPORT_LABEL_DONE_), EMAIL_IMPORT_LABEL_DONE_);
      }
    } else {
      if (message && !message.isUnread() && message.markUnread) message.markUnread();
      emailRemoveLabel_(thread, emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_), EMAIL_IMPORT_LABEL_QUEUED_);
      emailAddLabel_(thread, emailLabel_(EMAIL_IMPORT_LABEL_REVIEW_), EMAIL_IMPORT_LABEL_REVIEW_);
    }
  }
  var queue=emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_))||[];
  emailSaveQueue_(queue.filter(function(q){return q.id!==active.id;}));
  props.deleteProperty(EMAIL_IMPORT_ACTIVE_);
}

function emailRememberFingerprints_(outcomes,props) {
  var additions={},stamp=String(Date.now());
  outcomes.forEach(function(o){
    if(!['approved','pending-review','duplicate'].includes(o.state))return;
    (o.keys||[]).forEach(function(key){if(key)additions[EMAIL_IMPORT_FP_PREFIX_+emailSha256_(key)]=stamp;});
  });
  if(!Object.keys(additions).length)return;
  props.setProperties(additions,false);
  var all=props.getProperties(),entries=Object.keys(all).filter(function(x){return x.indexOf(EMAIL_IMPORT_FP_PREFIX_)===0;});
  if(entries.length>EMAIL_IMPORT_FP_LIMIT_){entries.sort(function(a,b){return Number(all[a])-Number(all[b]);});entries.slice(0,entries.length-EMAIL_IMPORT_FP_LIMIT_).forEach(function(x){props.deleteProperty(x);});}
}

function emailRequest_(path,method,payload,secret) {
  var token=secret||PropertiesService.getScriptProperties().getProperty('EMAIL_IMPORT_TOKEN');
  var response=UrlFetchApp.fetch(EMAIL_IMPORT_BASE_+path,{method:method,contentType:'application/json',headers:token?{Authorization:'Bearer '+token}:{},payload:payload?JSON.stringify(payload):undefined,muteHttpExceptions:true});
  var code=response.getResponseCode();
  if(code<200||code>=300){
    var error=new Error('Netlify HTTP '+code+' for '+path);
    error.httpCode=code;
    error.permanent=(code===400||code===401||code===403||code===413||code===422);
    throw error;
  }
  var body=response.getContentText();
  return body?JSON.parse(body):{};
}
function emailLabel_(name){return GmailApp.getUserLabelByName(name)||GmailApp.createLabel(name);}
function emailReadJson_(value){try{return value?JSON.parse(value):null;}catch(e){return null;}}
function emailAddress_(value){var m=String(value||'').match(/<([^>]+)>/);return String(m?m[1]:value||'').trim().toLowerCase();}
function emailSha256_(value){var bytes=Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,String(value),Utilities.Charset.UTF_8);return bytes.map(function(b){var x=(b+256)%256;return ('0'+x.toString(16)).slice(-2);}).join('');}

// Run manually only after end-to-end tests and credentials are ready.
function setupTrigger(){
  ScriptApp.getProjectTriggers().forEach(function(t){if(t.getHandlerFunction()==='processUnreadDealEmails')ScriptApp.deleteTrigger(t);});
  ScriptApp.newTrigger('processUnreadDealEmails').timeBased().everyHours(1).create();
}

// ---- Missed-deal recovery (safe backfill) -----------------------------------
// recoverMissedDealsDryRun(days): READ-ONLY report of eligible deal emails from
// the last `days` days (anywhere except spam/trash, read or unread, INCLUDING
// previously processed/labeled mail the old processor may have marked done
// prematurely). Makes zero Netlify requests and changes nothing.
// recoverMissedDealsQueue(days): queues those emails for the normal verified
// pipeline ONLY if script property EMAIL_BACKFILL_CONFIRM === 'RECOVER' (set it
// manually, run once, then delete it). It never marks mail read and never
// deletes labels; dedupe (fingerprints + server stable IDs) prevents duplicates.
function emailBackfillCandidates_(days) {
  var windowDays = Math.min(Math.max(Number(days) || 45, 1), 180);
  // Include previously processed/labeled and read mail: the old processor
  // prematurely marked incomplete emails processed, so excluding them would
  // miss exactly the deals backfill exists to recover. Safety comes from the
  // dry-run + confirmation gate and from dedupe (intake fingerprints here,
  // server stable IDs/price-aware keys at save time), not from label filters.
  var query = 'in:anywhere -in:spam -in:trash newer_than:' + windowDays + 'd';
  var props = PropertiesService.getScriptProperties();
  var out = [], seen = {}, scannedThreads = 0, truncated = false;
  for (var page = 0; page < EMAIL_IMPORT_MAX_PAGES_; page++) {
    var threads = GmailApp.search(query, page * 100, 100);
    if (!threads.length) break;
    scannedThreads += threads.length;
    threads.forEach(function(thread){
      var labelNames = (thread.getLabels ? thread.getLabels() : []).map(function(l){ return l.getName(); });
      var previouslyProcessed = labelNames.indexOf(EMAIL_IMPORT_LABEL_DONE_) >= 0 || labelNames.indexOf('deal-processed') >= 0;
      thread.getMessages().forEach(function(message){
        var id = message.getId();
        if (seen[id]) return; seen[id]=true;
        var subject = message.getSubject() || '';
        var text = message.getPlainBody() || '';
        if (!/(amazon|deal|coupon|promo|discount|sale)/i.test(subject + ' ' + text)) return;
        var filtered = emailFilterKnownOffers_(text, message.getBody() || '', props);
        out.push({id:id, threadId:thread.getId(), subject:subject,
          sender:emailAddress_(message.getFrom()), receivedAt:message.getDate().getTime(),
          unread:message.isUnread(), previouslyProcessed:previouslyProcessed,
          labels:labelNames, allOffersAlreadyKnown:!filtered.hasUnique});
      });
    });
    if (threads.length < 100) break;
    if (page === EMAIL_IMPORT_MAX_PAGES_ - 1) truncated = true;
  }
  out.scannedThreads = scannedThreads;
  out.truncated = truncated;
  return out;
}

function recoverMissedDealsDryRun(days) {
  var candidates = emailBackfillCandidates_(days);
  var report = {mode:'dry-run', candidates:candidates.length,
    scannedThreads:candidates.scannedThreads||0, scanTruncated:!!candidates.truncated,
    previouslyProcessed:candidates.filter(function(c){return c.previouslyProcessed;}).length,
    recoverable:candidates.filter(function(c){return !c.allOffersAlreadyKnown;}).length,
    alreadyKnown:candidates.filter(function(c){return c.allOffersAlreadyKnown;}).length,
    items:candidates};
  Logger.log(JSON.stringify(report));
  return report;
}
function recoverMissedDealsQueue(days) {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('EMAIL_BACKFILL_CONFIRM') !== 'RECOVER') {
    throw new Error('Backfill not confirmed: set EMAIL_BACKFILL_CONFIRM=RECOVER, run once, then delete the property. Use recoverMissedDealsDryRun(days) first.');
  }
  if (props.getProperty('EMAIL_PROCESSOR_ENABLED') !== 'true') {
    throw new Error('EMAIL_PROCESSOR_ENABLED is not true; queueing would strand mail. Enable the processor first.');
  }
  // Queue under the script lock so a concurrent processor run cannot lose
  // or duplicate entries, and consume the one-time confirmation up front so
  // it can never queue twice.
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('Email import is already running; backfill not queued.');
  try {
    props.deleteProperty('EMAIL_BACKFILL_CONFIRM');
    var queued = emailReadJson_(props.getProperty(EMAIL_IMPORT_QUEUE_)) || [];
    var existing = {}; queued.forEach(function(q){ existing[q.id]=true; });
    var activeJob = emailReadJson_(props.getProperty(EMAIL_IMPORT_ACTIVE_));
    if (activeJob && activeJob.id) existing[activeJob.id]=true;
    var added = 0, skippedQueueFull = 0;
    emailBackfillCandidates_(days).forEach(function(c){
      if (c.allOffersAlreadyKnown || existing[c.id]) return;
      if (queued.length >= EMAIL_IMPORT_QUEUE_MAX_) { skippedQueueFull++; return; }
      queued.push({id:c.id, threadId:c.threadId, subject:emailTrimText_(c.subject,EMAIL_IMPORT_SUBJECT_MAX_),
        sender:emailTrimText_(c.sender,EMAIL_IMPORT_SUBJECT_MAX_), receivedAt:c.receivedAt, state:'queued'});
      existing[c.id]=true; added++;
      var thread = GmailApp.getThreadById(c.threadId);
      if (thread) emailAddLabel_(thread, emailLabel_(EMAIL_IMPORT_LABEL_QUEUED_), EMAIL_IMPORT_LABEL_QUEUED_);
    });
    emailSaveQueue_(queued);
    Logger.log('Backfill queued ' + added + ' email(s); they stay unread until verified processing completes.');
    return {mode:'queued', added:added, queueLength:queued.length, skippedQueueFull:skippedQueueFull};
  } finally { lock.releaseLock(); }
}
