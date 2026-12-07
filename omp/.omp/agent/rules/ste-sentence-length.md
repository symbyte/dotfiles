---
description: Sentences in replies stay within the Simplified Technical English word limit
condition:
  - '(?:[\w''’,;:()"*`—-]+[ \t]+){25}[\w''’,;:()"*`—-]+'
scope: text
agents: [main]
interruptMode: never
repeatMode: always
---
Your last reply has a sentence with more than 25 words. Do not send it again or reply to this notice. In your next reply, write one idea per sentence. Use at most 20 words per instruction and 25 per description.
