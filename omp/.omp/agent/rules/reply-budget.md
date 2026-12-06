---
description: Final replies stay within the Writing to me length budget
condition:
  - '(?:\S[^\n]*\n\s*){12}\S'
  - '[\s\S]{1800}'
scope: text
agents: [main]
interruptMode: prose-only
repeatMode: always
---
This reply is over the budget in AGENTS.md, Writing to me: the answer in 5 lines or fewer, or at most 8 bullets. Write it again: lead with the answer, drop tables, run logs and recaps, define any shorthand, and offer the details instead of including them. If the user asked for depth (an outline, a report, a document, a draft to approve word for word), write it in full; this rule does not fire again on the rewrite.
