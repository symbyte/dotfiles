---
description: The answer stays within the Writing to me length budget
condition:
  - '^(?:[ \t\r]*\n)*(?:(?![ \t]*(?:[-*] +)?\*\*(?:Decision|Not done|Unverified|Risks|Failed steps|My choices|Details):\*\*)[ \t]*\S[^\n]*\n(?:[ \t\r]*\n)*){7}(?![ \t]*(?:[-*] +)?\*\*(?:Decision|Not done|Unverified|Risks|Failed steps|My choices|Details):\*\*)[ \t]*\S'
  - '^(?:(?!(?:\r?\n(?:[ \t\r]*\n)*|(?<![^\n]))[ \t]*(?:[-*] +)?\*\*(?:Decision|Not done|Unverified|Risks|Failed steps|My choices|Details):\*\*)[\s\S]){1000}'
scope: text
agents: [main]
interruptMode: never
repeatMode: always
---
Your last reply's answer was over the budget in AGENTS.md, Writing to me. Do not send it again or reply to this notice. Keep your next reply's answer within 3 lines or 5 bullets, unless the user asks for depth.
