---
"@animaapp/anima-sdk": patch
---

An aborted job now ends its stream with an `aborted` event, also when reattaching to it. Before, the event was dropped and the stream could stay open.
