# ADR 0016: More than one way to find each part of the Content Rewards submit window

- **Date:** 2026-11-28
- **Status:** Proposed. Drafted by an AI session at the owner's request ("make sure the new bundle covers this error in multiple ways so that even in future ui changes in content rewards submission card dont affect our submission process like this. dont make drastic changes or changes that would affect the current working of the program. ADD a couple more checks if the first one (current one) fails"); awaiting the owner's review.
- **Changes:** [ADR 0013](0013-content-rewards-submissions-in-cloudy.md) §3 (a page Cloudy does not recognise) and its consequence about site changes; `docs/spec/clip-submissions.md` (v3: states and steps 3 to 7); `docs/spec/content-rewards-site.md` (v2: the window of 2026-11-27, and how each part is found).

## Context

On 2026-11-27 at 18:03 UTC Cloudy tried to submit an Instagram reel to the Social Media Justice campaign. Content Rewards showed a different submit window from the one mapped on 2026-11-26: a campaign card at the top, "Submit clip link", a link field whose hint is `https://www.tiktok.com/@username/video...` instead of "Paste a link", and the check "Not already submitted to **any** campaign" instead of "to **a** campaign". Cloudy found the link field only by its "Paste a link" hint, so after 15 s it stopped the submission as **needs you**, before pasting anything. Three minutes later the same campaign showed the old window again, and Cloudy submitted the YouTube Short of the same clip; at 19:03 and 19:13 three other campaigns' reels went in through the old window too. The reel's 30 minutes ran out, so it could not be submitted.

Two more weaknesses showed when the new window was tried against a local copy of it:

- The window's reason was read as "everything above the checks after the fixed lines of 2026-11-26". In the new window, the campaign card ("$3.00 per 1K views", "Max $300 per clip" …) is above the checks, so even with the field found, every post would have ended **failed** with the card's words as its "reason".
- Any words Cloudy did not know ended the try as **failed**, even a harmless line the site might show about the pasted post.

## Decision

1. **Each part of the submit window can be found in more than one way.** The way of 2026-11-26 is always tried first, exactly as before; the others are tried only when it finds nothing, look only inside the window (a dialog), never at the page behind it, and take a part only when exactly one matches. Cloudy still uses the page's words, names and roles, never its styling, and no AI.

   | Part | 1st way (as before) | Other ways, in order |
   |---|---|---|
   | Link field | hint "Paste a link" | the one text box named like "Clip link" or "Video URL"; the one whose hint is itself a link (`https://www.tiktok.com/…`); the window's only text box, in a window that shows the agreement sentence or a "Submit clip" button |
   | The window | the dialog holding that field | the dialog holding a field found another way, the agreement sentence or box, or a "Submit clip" button |
   | Page button that opens it | exactly one "Submit clip" | only when there is none: exactly one "Submit a clip", "Submit your clip", "Submit content" and the like (never a bare "Submit") |
   | Agreement box | the box named "I've read the requirements…"; the window's only box | the one box named with "requirements", "I agree", "terms" |
   | Send button | exactly one "Submit clip" in the window | only when nothing there says "Submit clip": exactly one button named like "Submit" or "Submit link"; else the window's only submit-type button |
   | The checks | "…linked accounts", "Not already submitted to a campaign", "Posted within the last N minutes" | small changes of wording: "to any campaign", "past 30 minutes" |

   The rules for pressing the send button do not change: the window must be a dialog, the agreement box ticked, and exactly one send button pressable; the submission is written `sent` first; a sent one is never pressed again.

2. **The window's reason is never a line it showed before the link was pasted.** Cloudy keeps the window's lines from just before pasting, and leaves them (and any part of them) out of the reason. Read this way, the window of 2026-11-26 gives exactly the reasons it gave before.

3. **Words Cloudy does not know are not a refusal until the send button agrees.** A reason Cloudy knows ends the try as before ("already in this campaign": done; "already in another": failed; "can be submitted for 30 minutes": missed), and so do other words that read as a refusal ("not", "isn't", "already", "invalid", "error", "unsupported" …): failed, word for word, as before. Other words: Cloudy ticks the box and looks at the send button. Greyed out: failed with the words, as before. Pressable: Cloudy goes on, and the words go to the log (and into a dry run's message).

4. **A greyed-out send button is given up to 10 seconds** after the box is ticked (the site may still be checking the link) before the try ends as failed.

5. **A page Cloudy does not recognise is tried again before a person is asked.** No link field, no single send button, a box that will not tick, or not exactly one "Submit clip" button on the campaign page: the submission goes back to **waiting** with the words of what it saw and a screenshot, and the next run 2 minutes later tries again from the start (Submissions page first). After its 4th try (`MAX_ATTEMPTS`, unchanged) it stops as **needs you**: "Tried 4 times without success. Last: …". Nothing is pressed meanwhile. A sign-in page, a code, a captcha or a bot check still stops it at once.

## Consequences

- The window Content Rewards showed on 2026-11-27 now goes through every step (tested on a local copy of it: a fresh link is sent exactly once and confirmed, the site's reasons are read word for word). A window that changes only some of its words or its layout is likely to go through too.
- A window that has changed beyond these ways still stops, now after up to 4 tries (about 8 minutes) instead of at once. The bell then says "needs you"; the 15-minute alert still comes at 15 minutes, so there is time to submit by hand. While it is retried, the Submissions page shows it as waiting with what Cloudy saw.
- Cloudy may now press Submit clip while the window shows words it does not know, but only when they do not read as a refusal and the site itself has made the button pressable.
- The window's text is read once more per try (before pasting), and a refused link can take up to 10 s longer. A run still stops at 4 minutes.
- No new table, setting or cron job. `cloudy-push cr-map` on the PC uses the same steps and finds the new window the same way; it still never sends.
