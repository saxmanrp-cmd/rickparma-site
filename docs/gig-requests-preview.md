# GIG Song Requests preview feed

Adds authenticated read-only GET /api/admin/gig-requests using the existing Pay Hub bearer/session check. The native preview is installed in GIG Personal on both iPad and Duo; regular GIG excludes it. Production deployment and private device sign-in are verified separately; publishing this branch is not activation.

The adapter reads existing manager catalog/settings, request log, payment intents and consumed free claims. It creates no counters, payment handling, SMS, catalog or claim writes. Paid acceptance requires PAID plus supported provider and provider-payment ID. Pending/failed/unverified statuses stay visible but cannot enter the app queue. Native stable delivery IDs prevent repeat insertion. Existing web request IDs are preserved.

Legacy FREE entries are correlated to exact catalog songs and consumed server claims within five minutes, nearest first and at most once per claim per response. Raw claim tokens are never returned. This is a conservative compatibility projection, not a durable accepted-event stream. The browser log is capped and can lose concurrent writes; 500 recent payments/claims are read. Long offline gaps may exceed the feed window. A durable server acceptance reference remains future work.

Prepared activation fix: request-safety.js now always calls the existing /api/song-free-alert acceptance endpoint before logging a FREE request, including when text alerts are muted. The existing backend still owns claim validation and SMS mute. Rejected claims are not logged or locked as submitted. No spin counters, payment verification, prices, manager settings or server SMS behavior changed. This additional guest change has not been published or deployed.

Validation: node --test tests/song-free-activation.test.mjs tests/gig-requests.test.mjs tests/song-request-modes.test.mjs tests/song-request-dinner.test.mjs tests/dj-checkout.test.mjs tests/pay-manager-completed.test.mjs tests/pay-manager-display.test.mjs — 22 passed. New tests include unauthorized access, no service writes, verified paid/BOGO/DJ projection, incomplete payment exclusion, free claims and replay, and the actual existing tenth-device/four-verified-payment spin rules. All use fixtures/in-memory SQLite. No live request, charge or alert was sent.

The four activation checks execute the actual guest sender, server one-use acceptance and protected feed against in-memory SQLite. They cover muted/enabled texts, duplicate taps/token replay, rejected claims, master off, preserved log IDs, and no raw token exposure. All alert and payment/service calls are fixtures. No real SMS or charge was sent.


## Connected live queue

GIG Personal now follows membership in the existing `/song-requests-log` instead of a second device receiving toggle. Each paid projection includes `active`, based only on the original `r` + payment-intent ID being present in that log. FREE projections already originate in that log and include `active: true`. This flag is independent of verification: PAID plus the supported provider and provider payment ID are still required. An unverified checkout/log label cannot become paid through this change. Payment history outside the current log remains inactive, avoiding accidental bulk replay when connected. IDs, BOGO parts, DJ metadata, authentication, no-store response policy, existing payment database, counters, request log and all write behavior are unchanged.

The exact 7:12 PM Bust a Move + 24K Magic ID was found in both physical devices’ verified cached feeds and the live Song Requests page. The native receiving gate was off on both, with no delivery receipt. Regression fixtures cover this event’s original IDs and title/catalog parsing, live vs historical membership, paid DJ visibility, repeat delivery identity, and an unverified live record remaining unverified. No live record was dismissed or modified during inspection.
