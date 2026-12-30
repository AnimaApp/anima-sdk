---
"@animaapp/anima-sdk-react": patch
---

`createJob` never sends the create request twice. Every error event from the server now ends the job, whatever its name. After a dropped connection the job is resumed through `jobsUrl`, with up to 10 failed attempts in a row; without `jobsUrl`, or when the connection drops before the job has an id, `createJob` fails with "Connection closed before the 'done' message" instead of starting a second job. An aborted job no longer stays `pending`.
