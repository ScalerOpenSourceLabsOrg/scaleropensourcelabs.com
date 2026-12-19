// The club's Cloud Functions. Five of them, in three unrelated jobs:
//
//   emailOnApplication    emails the organisers when a row lands in `applications`.
//   syncContributions     nightly, fetches every member's GitHub pull requests.
//   refreshContributions  the same fetch for one member, on demand from the dashboard.
//   tallyResponses        recounts a poll whenever somebody answers it.
//   boardOnMembership     rebuilds the leaderboard when an organiser admits or removes someone.
//
// A NOTE ON THE FIRST ONE, because it is easy to read this file and assume it still
// fires. It triggers on `applications/{id}`, which is the LEGACY collection from before
// sign-in existed — nothing writes there any more; the profile at `users/{uid}` replaced
// it. So this function is currently dormant. It is kept rather than deleted because the
// rows already in that collection are still protected by it in the rules, and because
// pointing it at `users/{uid}` is a decision about whether organisers want an email per
// sign-up, not a tidy-up. Whoever makes that decision should change the `document` below
// and check format.js still matches the profile's field list.
//
// ---------------------------------------------------------------------------------
// EMAIL THE ORGANISERS WHENEVER SOMEBODY APPLIES.
//
// Triggered by the document being created, NOT by the form. That ordering is the whole
// design: the applicant's submit succeeds or fails on the Firestore write alone, so if
// SMTP is down, the mailbox is full, or this function throws, the application is still
// safely stored and nobody loses their submission. An email failure is an inconvenience
// for the organisers, never a lost applicant.
//
// It also means this cannot be used to confirm delivery to the applicant. It is a
// notification to the club, not a receipt to the student — the form's own success panel
// is the receipt.
//
// WHAT THIS COSTS. Outbound network from Cloud Functions requires the Blaze
// (pay-as-you-go) plan. For a student club's application volume the usage sits inside
// the free allowance, but a billing account must exist on the project. There is no way
// around that: it is Google's restriction on egress, not a choice made here.
//
// CREDENTIALS. Two secrets, held in Google Secret Manager via defineSecret and never in
// this repo, never in .env, and never in a NEXT_PUBLIC_ variable:
//
//   firebase functions:secrets:set SMTP_URL
//   firebase functions:secrets:set MAIL_TO
//
// SMTP_URL is a connection string, which keeps this provider-agnostic — Gmail with an
// app password, the domain's own mailbox, SendGrid, Mailgun, Resend, anything that
// speaks SMTP. Chosen over a provider SDK deliberately: the club should not have to
// migrate this function if it changes email host.
//
//   smtps://user%40example.com:app-password@smtp.gmail.com:465
//
// The username and password must be URL-encoded — an @ in the username or a / in the
// password will otherwise silently truncate the string and the connection fails with a
// confusing auth error.

const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const { setGlobalOptions } = require("firebase-functions/v2");
const logger = require("firebase-functions/logger");
const nodemailer = require("nodemailer");

const { formatApplication } = require("./format");

const SMTP_URL = defineSecret("SMTP_URL");
const MAIL_TO = defineSecret("MAIL_TO");

// asia-south1 to sit beside the Firestore database. A function in another region works
// but pays a cross-region round trip on every trigger for no reason.
setGlobalOptions({ region: "asia-south1", maxInstances: 10 });

exports.emailOnApplication = onDocumentCreated(
  {
    document: "applications/{id}",
    secrets: [SMTP_URL, MAIL_TO],
    // One retry is worth having for a transient SMTP failure; more than that risks
    // sending the same application repeatedly, which is worse than missing one.
    retry: false,
    timeoutSeconds: 60,
  },
  async (event) => {
    const snap = event.data;
    if (!snap) {
      logger.warn("Triggered with no document; nothing to send.");
      return;
    }

    const data = snap.data();
    const { subject, text, replyTo } = formatApplication(data, event.params.id);

    const url = SMTP_URL.value();
    const to = MAIL_TO.value();

    // Degrade to a log rather than throwing. An unconfigured function that crashes fills
    // the error log and tells nobody anything useful; this way the application is stored,
    // the body is visible in `firebase functions:log`, and the fix is obvious.
    if (!url || !to) {
      logger.warn(
        "SMTP_URL or MAIL_TO is not set, so no email was sent. The application IS saved.",
        { subject },
      );
      return;
    }

    try {
      const transport = nodemailer.createTransport(url);
      await transport.sendMail({
        // From must be an address the SMTP account is allowed to send as, so it is
        // derived from the connection rather than invented. Many providers silently
        // rewrite or reject a mismatched From.
        from: to,
        to,
        replyTo,
        subject,
        text,
      });
      logger.info("Application email sent.", { id: event.params.id });
    } catch (err) {
      // Logged, not rethrown. The document is already written and committed; throwing
      // would only mark the trigger failed and, with retries on, could email twice.
      logger.error("Could not send the application email. The application IS saved.", {
        id: event.params.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
);

// ---------------------------------------------------------------------------------
// GITHUB CONTRIBUTIONS
//
// Two entry points onto the same work: a scheduled sweep that keeps every member's row
// warm, and a callable so a member who merged something an hour ago does not have to wait
// for tomorrow.
//
// WHY THIS IS A FUNCTION AND NOT A FETCH IN THE BROWSER. Both halves of the answer are in
// web/lib/contributions.ts, and both are decisive: a browser gets 60 unauthenticated
// GitHub requests an hour PER IP, which on a college network is 60 an hour for the whole
// club; and a count the client writes is a count the client can invent. The Admin SDK
// here bypasses firestore.rules, which is exactly why `contributions/{uid}` is
// `allow write: if false` for every client including its owner.
//
// CREDENTIALS. One optional secret:
//
//   firebase functions:secrets:set GITHUB_TOKEN
//
// A fine-grained personal access token with NO scopes at all is enough — this only reads
// public data, and the token is for the rate limit rather than for access. Without it the
// sweep still runs and simply gets much less far before GitHub refuses; with it, the
// search limit goes from 10 requests a minute to 30.

const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
// FieldValue from the modular entry point: `admin.firestore.FieldValue` is undefined
// inside the Functions emulator, which wraps the namespaced export.
const { FieldValue } = require("firebase-admin/firestore");

const { fetchContributions, isValidHandle } = require("./github");

const GITHUB_TOKEN = defineSecret("GITHUB_TOKEN");

// Initialised once, at module load, guarded because both functions in this file share the
// process and a second initializeApp() throws.
if (!admin.apps.length) admin.initializeApp();

/** Collection names, which MUST match web/lib/firebase.ts. Different strings here means
 *  the sweep writes rows the dashboard never reads — and nothing fails, which is what
 *  makes it worth stating rather than inlining. `npm run rules` asserts these. */
const USERS = "users";
const CONTRIBUTIONS = "contributions";
const FORMS = "forms";
const RESPONSES = "responses";
// The published ranking. One document, rebuilt nightly and on membership changes — see
// rebuildLeaderboard() and boardOnMembership.
const LEADERBOARD = "leaderboard";
const BOARD_ID = "current";

/** THREE search requests per member — merged, open, and issues opened — against a
 *  30-per-minute authenticated limit means one member every 6 seconds is the ceiling. 7s
 *  leaves a little headroom.
 *
 *  It was 5s when there were two searches. Whoever adds a fourth moves this again:
 *  functions/github.js is where the count lives, and the two have to agree or the sweep
 *  rate-limits itself partway through the club and stops. */
const GAP_MS = 7000;

/** How many members one scheduled run will refresh.
 *
 *  A CAP RATHER THAN A LONGER TIMEOUT, and the cap is the honest half of the design.
 *  Cloud Functions v2 stops at 3,600s; at GAP_MS per member a full club sweep would
 *  approach that as membership grows, and a run killed mid-sweep leaves an arbitrary half
 *  of the club stale with nothing saying so. Instead each run takes the 100 STALEST rows,
 *  so the whole club is covered every ceil(n/100) days in a deterministic order. At 100
 *  members that is daily; at 400 it is every four days, and the dashboard's "checked N
 *  days ago" line is what makes that visible rather than mysterious. */
const MAX_PER_RUN = 100;

/** A member may ask for a refresh this often. Enforced HERE rather than in the client,
 *  because a client-side timer is a suggestion — and this is the only path by which a
 *  signed-in member can cause outbound requests, so it is the one that needs a limit. */
const COOLDOWN_MS = 10 * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetch one member's contributions and store them.
 *
 *  `synced_at` is written even for a not_found handle, and deliberately: without it a
 *  typo'd handle would be retried on every run forever, and the cooldown would never
 *  engage for the person most likely to press the button repeatedly. */
async function syncOne(uid, handle, token) {
  const data = await fetchContributions(handle, token);
  await admin
    .firestore()
    .collection(CONTRIBUTIONS)
    .doc(uid)
    .set({ uid, ...data, synced_at: FieldValue.serverTimestamp() });
}

/** Read a row back as plain JSON, for handing to a callable's caller.
 *
 *  NEEDED BECAUSE THE WRITE ABOVE STORES A SENTINEL, not a time. Returning the object
 *  that was written hands the client `{_methodName: "serverTimestamp"}`, which toDate()
 *  cannot read and which renders as "checked never" immediately after a successful sync —
 *  the one moment the reader is looking straight at it. */
async function readOne(uid) {
  const snap = await admin.firestore().collection(CONTRIBUTIONS).doc(uid).get();
  if (!snap.exists) return null;
  const d = snap.data();
  return {
    ...d,
    // A Firestore Timestamp does not survive the callable's JSON encoding as anything
    // useful, so it crosses as ISO and toDate() parses the string on the other side.
    synced_at: d.synced_at?.toDate?.().toISOString() ?? null,
  };
}

/** THE CLUB'S LEADERBOARD, AS ONE DOCUMENT.
 *
 *  WHY IT IS DERIVED HERE RATHER THAN QUERIED BY THE CLIENT. `contributions` is
 *  get-only to its owner and list-only to an admin, and that rule is load-bearing: a
 *  member who could list the collection could read every other member's counts
 *  whether or not anything rendered them. A leaderboard needs the ranking, not the
 *  collection, so the Admin SDK computes the ranking and publishes the one document
 *  members are allowed to see. The private collection stays private.
 *
 *  WHAT IS IN IT IS THE WHOLE DISCLOSURE. Name, handle and three counts — nothing
 *  from the profile that a member did not already publish about themselves. Email,
 *  hostel, batch and path are on the same user document and none of them appear here;
 *  whoever adds a field adds it to a page every member of the club can read.
 *
 *  ADMITTED MEMBERS ONLY, not every verified address. Signing in proves somebody
 *  studies here, which was never membership in anything (see `membership` in
 *  web/lib/profile.ts) — and this is the club's board, published to the club. The
 *  read rule in firestore.rules says isClubMember() for the same reason, so the two
 *  halves agree: the people on it are the people who can see it.
 *
 *  AND ONLY PEOPLE WHO GAVE A HANDLE, which is what makes appearing voluntary. There
 *  is no opt-out switch because there is no row to opt out of until a member types a
 *  GitHub username into their own profile; clearing that field removes them from the
 *  next build. If the club ever wants to be on the board without publishing a handle,
 *  that is a real opt-in field and a rules change, not a tweak here.
 *
 *  BUILT BY THE NIGHTLY SWEEP AND ON MEMBERSHIP CHANGES (boardOnMembership, at the end
 *  of this file), because who is on the board changes then. NOT on refresh: the obvious
 *  addition is to rebuild it at the end of refreshContributions() so a member who just
 *  merged something sees
 *  themselves move — and that is two full collection reads per press of a button with
 *  a ten-minute cooldown, on the one path a member can trigger at will. The board
 *  carries `built_at` and the page says "as of ..." instead, which is both cheaper and
 *  more honest than a number that is fresh for one row and a day old for the rest. */
const BOARD_SIZE = 100;

async function rebuildLeaderboard() {
  const db = admin.firestore();
  const [members, counts] = await Promise.all([
    db.collection(USERS).get(),
    db.collection(CONTRIBUTIONS).get(),
  ]);
  const profiles = new Map(members.docs.map((d) => [d.id, d.data()]));

  const rows = counts.docs
    .map((d) => ({ uid: d.id, ...d.data() }))
    .filter((c) => {
      const p = profiles.get(c.uid);
      // A handle GitHub could not find is dropped rather than ranked at zero. "Nobody
      // by that name" and "nothing merged yet" are different facts, and only one of
      // them belongs on a board about what people have done.
      return p && p.membership === "member" && !c.not_found && isValidHandle((c.github ?? "").trim());
    })
    .map((c) => ({
      uid: c.uid,
      // The handle is the fallback name, not "Anonymous": a member with a blank name
      // is a profile mid-edit, and @handle still identifies them to their own club.
      name: String(profiles.get(c.uid).name ?? "").trim() || c.github.trim(),
      github: c.github.trim(),
      merged: c.merged ?? 0,
      repos: c.repos ?? 0,
      // NULL, NOT ZERO, for a row synced before the function counted issues — the same
      // distinction web/lib/contributions.ts makes for the same reason. Telling somebody
      // who has filed a dozen bug reports that they have filed none is worse than saying
      // we have not looked.
      issues: typeof c.issues === "number" ? c.issues : null,
    }))
    .sort(
      (a, b) =>
        b.merged - a.merged ||
        b.repos - a.repos ||
        (b.issues ?? 0) - (a.issues ?? 0) ||
        a.name.localeCompare(b.name),
    );

  await db
    .collection(LEADERBOARD)
    .doc(BOARD_ID)
    .set({
      rows: rows.slice(0, BOARD_SIZE),
      // How many were ranked in total, so a member who is not in the top hundred can be
      // told that plainly rather than being left to wonder whether the sync missed them.
      counted: rows.length,
      built_at: FieldValue.serverTimestamp(),
    });

  logger.info(`Leaderboard rebuilt: ${rows.length} ranked, top ${Math.min(rows.length, BOARD_SIZE)} published.`);
}

exports.syncContributions = onSchedule(
  {
    // 04:00 IST — the middle of the night for the only people who use this. The timezone
    // is stated rather than left at UTC so the schedule means what it reads.
    schedule: "0 4 * * *",
    timeZone: "Asia/Kolkata",
    secrets: [GITHUB_TOKEN],
    timeoutSeconds: 3600,
    // ONE INSTANCE, ALWAYS. Two overlapping sweeps would double the request rate against
    // a limit this is carefully sized under, and the throttle would mean nothing.
    maxInstances: 1,
    retryCount: 0,
  },
  async () => {
    const token = GITHUB_TOKEN.value() || "";
    if (!token) {
      logger.warn(
        "GITHUB_TOKEN is not set. The sweep runs against the unauthenticated limit " +
          "(10 searches a minute) and will not get far. Set it with: " +
          "firebase functions:secrets:set GITHUB_TOKEN",
      );
    }

    const db = admin.firestore();
    // Every member who gave a handle. `github` is optional on the profile, so this is a
    // subset of the roster.
    const members = await db.collection(USERS).get();
    const withHandles = members.docs
      .map((d) => ({ uid: d.id, handle: (d.data().github ?? "").trim() }))
      .filter((m) => isValidHandle(m.handle));

    // STALEST FIRST, so MAX_PER_RUN rotates through the club rather than refreshing the
    // same hundred people every night. Never-synced rows sort first, having no timestamp.
    const existing = await db.collection(CONTRIBUTIONS).get();
    const syncedAt = new Map(
      existing.docs.map((d) => [d.id, d.data().synced_at?.toMillis?.() ?? 0]),
    );
    withHandles.sort((a, b) => (syncedAt.get(a.uid) ?? 0) - (syncedAt.get(b.uid) ?? 0));

    const batch = withHandles.slice(0, MAX_PER_RUN);
    logger.info(
      `Syncing ${batch.length} of ${withHandles.length} members with a GitHub handle.`,
    );

    let done = 0;
    let failed = 0;
    for (const m of batch) {
      try {
        await syncOne(m.uid, m.handle, token);
        done++;
      } catch (err) {
        failed++;
        if (err.code === "rate-limit") {
          // STOP, DO NOT CARRY ON. Once GitHub is refusing, every further request in this
          // run is also refused — continuing turns one rate limit into a hundred, and the
          // remaining members are picked up tomorrow anyway because they are now the
          // stalest rows.
          logger.warn(`Rate limited after ${done} members. Stopping; the rest are next run.`);
          break;
        }
        // Anything else is one member's problem, not the sweep's. Logged and skipped.
        logger.error("Could not sync one member.", {
          uid: m.uid,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await sleep(GAP_MS);
    }

    logger.info(`Sync finished. ${done} updated, ${failed} failed.`);

    // THE BOARD IS REBUILT EVEN WHEN THE SWEEP GOT NOWHERE, including after a rate limit
    // broke out of the loop above. It is derived from what is stored, not from what this
    // run fetched, so skipping it on a bad night would leave yesterday's document in
    // place while `built_at` said yesterday — which is correct but useless. Rebuilding
    // costs two collection reads and makes the timestamp mean "we looked", which is the
    // thing the page promises its reader.
    try {
      await rebuildLeaderboard();
    } catch (err) {
      // A failed board does not fail the sync. The counts are the record; the ranking is
      // a view of it, and a stale view is worth more than a run marked failed.
      logger.error("Could not rebuild the leaderboard.", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
);

exports.refreshContributions = onCall(
  { secrets: [GITHUB_TOKEN], timeoutSeconds: 60, maxInstances: 10 },
  async (request) => {
    const auth = request.auth;
    // THE UID COMES FROM THE TOKEN, NEVER FROM A PARAMETER. That is the whole reason this
    // is a callable rather than an HTTP endpoint: a uid passed in the body is a uid
    // somebody can change, and this would become "refresh anybody's row".
    if (!auth?.uid) throw new HttpsError("unauthenticated", "Sign in first.");

    // THE SAME DOMAIN RULE AS firestore.rules, RESTATED — because the Admin SDK below
    // does not go through the rules at all. Without this, a Google account on any domain
    // could call this function and spend the club's GitHub rate limit. If the domain in
    // web/lib/firebase.ts changes, it changes here too.
    const email = String(auth.token?.email ?? "").toLowerCase();
    if (auth.token?.email_verified !== true || !/^[^@]+@sst\.scaler\.com$/.test(email)) {
      throw new HttpsError("permission-denied", "Members only.");
    }

    const db = admin.firestore();
    const profile = await db.collection(USERS).doc(auth.uid).get();
    const handle = (profile.data()?.github ?? "").trim();
    if (!isValidHandle(handle)) return { ok: false, reason: "no-handle" };

    const current = await db.collection(CONTRIBUTIONS).doc(auth.uid).get();
    const last = current.data()?.synced_at?.toMillis?.() ?? 0;
    // The cooldown is SKIPPED when the stored row is for a different handle. Somebody who
    // has just corrected a typo should not be told to wait ten minutes to see the fix —
    // that is the one moment they will certainly press the button twice.
    const sameHandle =
      (current.data()?.github ?? "").trim().toLowerCase() === handle.toLowerCase();
    if (sameHandle && Date.now() - last < COOLDOWN_MS) {
      return { ok: false, reason: "cooldown" };
    }

    try {
      await syncOne(auth.uid, handle, GITHUB_TOKEN.value() || "");
      const stored = await readOne(auth.uid);
      if (stored?.not_found) return { ok: false, reason: "not-found" };
      return { ok: true, contributions: stored };
    } catch (err) {
      // Logged with the distinction, returned without it: "we are being throttled" and
      // "GitHub is down" are different things to whoever reads the logs and the same
      // sentence to a member, who can only try again either way.
      logger.error("Refresh failed.", {
        uid: auth.uid,
        code: err.code ?? "unknown",
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, reason: "github-down" };
    }
  },
);

// ---------------------------------------------------------------------------------
// POLL TALLIES
//
// Recomputes forms/{formId}.tally whenever a response is written.
//
// WHY A FUNCTION AND NOT A CLIENT-SIDE COUNTER. `tally` is refused to every client by
// firestore.rules — including the admin who created the form — because a count the client
// supplies is a count the client invented. The obvious alternative, letting a member
// increment a counter as they vote, cannot be made safe in rules: a rule can check that
// the new count is the old count plus one, but it CANNOT check that the increment came
// with an actual vote, so anybody could push a number up without answering anything.
//
// IT RECOMPUTES FROM SCRATCH RATHER THAN INCREMENTING, and that is the decision worth
// defending. Incrementing is O(1) and wrong in three ordinary situations: a member
// changing their answer (decrement the old, increment the new), a retried function
// invocation (double count), and any write that lands while another is in flight. Reading
// every response and counting is O(n) per write, which for a club poll is a few hundred
// documents — and it is ALWAYS right, including after a bug, because it derives the
// answer rather than accumulating it. If the club ever runs a poll with tens of thousands
// of responses, revisit this; at that point a distributed counter is the standard answer.
//
// ONLY `choice` AND `multi` FIELDS ARE COUNTED. Tallying free text would produce one
// bucket per person, which is not a tally.

const { onDocumentWritten } = require("firebase-functions/v2/firestore");

exports.tallyResponses = onDocumentWritten(
  {
    document: "forms/{formId}/responses/{uid}",
    // ONE AT A TIME PER DEPLOYMENT. Two invocations recomputing the same form
    // concurrently would both read, both count, and the slower one would write a total
    // that is missing the other's response. Serialising costs latency nobody perceives on
    // a club poll and removes the whole class of lost update.
    maxInstances: 1,
    retry: false,
    timeoutSeconds: 120,
  },
  async (event) => {
    const formId = event.params.formId;
    const db = admin.firestore();

    const formRef = db.collection(FORMS).doc(formId);
    const form = await formRef.get();
    if (!form.exists) {
      logger.warn("A response was written to a form that does not exist.", { formId });
      return;
    }

    const data = form.data();
    // Nothing to show, nothing to compute. A sign-up sheet is not a poll and its
    // organisers read the responses directly.
    if (data.show_tally !== true) return;

    const counted = (data.fields ?? []).filter(
      (f) => (f.type === "choice" || f.type === "multi") && Array.isArray(f.options),
    );
    if (!counted.length) return;

    const responses = await formRef.collection(RESPONSES).get();

    // Every option starts at zero, so an option nobody picked renders as "0" rather than
    // vanishing from the bars — which would make a poll look like it had fewer choices
    // than it offered.
    const tally = {};
    for (const f of counted) {
      tally[f.id] = {};
      for (const o of f.options) tally[f.id][o] = 0;
    }

    for (const doc of responses.docs) {
      const answers = doc.data().answers ?? {};
      for (const f of counted) {
        const a = answers[f.id];
        // An answer naming an option the form no longer offers is DROPPED rather than
        // added as a new bucket: options can be edited after responses arrive, and a
        // tally that grew a row for a deleted option would read as a live choice.
        for (const v of Array.isArray(a) ? a : [a]) {
          if (typeof v === "string" && v in tally[f.id]) tally[f.id][v] += 1;
        }
      }
    }

    // merge:true so this touches nothing else on the form. A full set would race with an
    // organiser editing the question at the same moment and silently revert their edit.
    await formRef.set({ tally }, { merge: true });
    logger.info("Tally updated.", { formId, responses: responses.size });
  },
);


// ---------------------------------------------------------------------------------
// LEADERBOARD ON MEMBERSHIP CHANGE
//
// The board lists admitted members only, so an organiser admitting somebody used to
// leave them off it until the nightly sweep, and removing somebody left them on it for
// the same day. This rebuilds the board as soon as `membership` changes on a profile.
//
// IT FIRES ON EVERY PROFILE WRITE and returns at once unless `membership` itself
// changed, so a member editing their own name costs one invocation and no reads.
//
// A NEW MEMBER WHO WAS NEVER SYNCED IS FETCHED FIRST. The sweep covers 100 rows a night,
// so somebody who added a handle today may have no counts yet, and rebuilding without
// them would still leave them off. One member is three GitHub searches, on a path only
// an organiser can trigger. A fetch that fails is logged and the board is rebuilt
// anyway; they are picked up by the next sweep.
//
// ONE INSTANCE, so an organiser admitting ten people in a row gets ten rebuilds in
// order rather than ten racing writes. Each rebuild is two collection reads.
exports.boardOnMembership = onDocumentWritten(
  {
    document: "users/{uid}",
    secrets: [GITHUB_TOKEN],
    maxInstances: 1,
    retry: false,
    timeoutSeconds: 120,
  },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    const was = before?.membership === "member";
    const is = after?.membership === "member";
    if (was === is) return;

    const uid = event.params.uid;
    const handle = (after?.github ?? "").trim();
    if (is && isValidHandle(handle)) {
      const row = await admin.firestore().collection(CONTRIBUTIONS).doc(uid).get();
      const sameHandle =
        (row.data()?.github ?? "").trim().toLowerCase() === handle.toLowerCase();
      if (!row.exists || !sameHandle) {
        try {
          await syncOne(uid, handle, GITHUB_TOKEN.value() || "");
        } catch (err) {
          logger.error("Could not sync a new member before rebuilding the board.", {
            uid,
            code: err.code ?? "unknown",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    await rebuildLeaderboard();
  },
);
