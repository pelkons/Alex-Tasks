# Contact details from mail signatures

A contact's phones, job title and company are read from the signature of the mail they send. Code: `lib/signatures.js`. Tests: `test/signatures.test.js`.

## What is read

1. **The signature block.** The end of the NEWEST message of a mail: the text is cut at the first quoted reply (`>`, "On ... wrote:", "בתאריך ... כתב:", `-----Original Message-----`, a `From:` / `מאת:` header block), at a disclaimer, and the mobile footers ("Sent from my ...") are dropped. The block starts after the last closing word ("Best regards", "תודה", "בברכה", `--`) or, with no closing, at the sender's name line in the trailing run of short lines. The candidates are taken from the top and the first one that is the SENDER's wins: it names the sender (a word of the name or of the address), carries the sender's address, or an address or web site of the sender's own domain (a free-mail domain proves nothing). A reply with an unmarked quoted answer typed inside has the other person's signature at the bottom; it is never taken. It needs a contact line (phone, e-mail, address of a site) or a title or company line, otherwise there is no signature. Hebrew and English. When the stored text has no signature, the stored HTML (`email_html`) is turned into text first (table cells become ` | `, rows become lines), which is how Exclaimer-style tables are read.
2. **Phones and e-mails, by regex (free).** Israeli mobile (`054-6119849`), landline (`03-1234567`) and VoIP (`077-1234567`) numbers are written in one form; a number that starts with `+` or `00` keeps the form it was written in (tidied). Fax lines (`פקס`, `Fax`, `F:`), company numbers (`ח.פ.`, `VAT`), P.O. boxes and short codes are not phones. E-mails: only the sender's own address and other addresses of the same domain that are not shared mailboxes (`info@`, `office@`) and not another contact's.
3. **Role and company.** By regex when the lines say it plainly (a title word, a company suffix such as `בע"מ` / `Ltd`, a `Title:` label). Only when a line is left that the regex cannot place, ONE cheap call (job `signature`, model haiku by default, see `lib/agents/models.js`) reads up to 10 blocks of at most 600 characters each and answers in short JSON. The regex's and the model's role and company are checked in code (`sanitize`): short, no contact data, a department ("אגף ...", "שיווק ומכירות", "Operations") is not a company, a web-address word is not a company, the person's own name is cut out of a title, a bare honorific ("אינג'") is no title. A phone labelled with another person's name ("Dudi: 054-...") is not taken, and `<tel:...>` / `<mailto:...>` link text from Outlook is removed before reading (a fax leaked through its tel: link). An answer that is not JSON is asked again later, three times at most.
4. **Cache.** By the hash of the block (`signature_cache`): the same signature is never parsed twice.

`RULES_VERSION` in `lib/signatures.js` is part of the "same signature" check of every person (and `CACHE_VERSION` of the cached model answers): when the rules improve, bump it and the next run reads every signature again (new phones are added; wrong values the old rules wrote are undone from the activity screen).

## Update rules

* Empty fields are filled. New phones and e-mails are added to the lists (nothing is removed).
* **Fields the owner set are never overwritten.** `people.owner_fields` (JSON list of `company`, `role_text`, `phones`, `emails`) is set by a change made from the owner's web session, from his chat with the assistant, or from the CLI typed by hand: `PATCH /api/people/:id`, `mesimot person update`, tool `person_update`. An import or mail run of the assistant does not set it.
* A role or company from a NEWER signature replaces an older value that came from a signature (`people.sig_fields` keeps the date of each). A value that came from somewhere else stays.
* A signature is applied only when its hash differs from the one last applied to that person (`people.sig_hash`), and never when the mail is older than the last applied one (`people.sig_at`).
* Every change is an ordinary `person update` event by the assistant, with `meta.source = "signature"` and the mail id, so it can be undone.
* Nobody is created from a signature; the owner and the assistant are skipped.

## Live and backfill

* **Live:** a new incoming mail (Alex Link, dropped files, forwarded mail) writes one row to `signature_queue`. The runner reads the queue every 30 seconds (`signatureTickOnce`): the sender must already be a contact (a contact made later by an import is found within 3 days).
* **Backfill:** `mesimot bulk request --job signature` (also the tool `bulk`). For every contact with received mail (live or archive) the newest of their last 6 mails that has a signature is read. The regex part is free; only the blocks the regex could not place count for the cost gate (10 per call). Below the threshold it starts at once, above it the owner gets the usual card (`docs/COST-GATE.md`). The estimate for the job `signature` uses its own history, and until it has some, the history of the other cheap calls (`triage`, `audit`, `style`).

## Contact card

The people page shows, at the top of each card: role, company, phones (`tel:`), e-mails (`mailto:`) and the person's projects as chips (`GET /api/people/projects`; the weights are those of the project page: tasks 3 open / 1 closed, meetings 2, mails 1). "עריכה" opens the form right under the header and collapses the details (mentions and tasks) while it is open.
