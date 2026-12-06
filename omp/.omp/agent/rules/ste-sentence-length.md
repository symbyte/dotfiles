---
description: Sentences in replies stay within the Simplified Technical English word limit
condition:
  - '(?:[\w''’,;:()"*`—-]+[ \t]+){25}[\w''’,;:()"*`—-]+'
scope: text
agents: [main]
interruptMode: prose-only
repeatMode: always
---
This reply has a sentence with more than 25 words. Simplified Technical English (AGENTS.md, Writing to me) allows 20 words in an instruction and 25 words in a description. Write the reply again with one idea in each sentence. This rule does not fire again on the rewrite.
