---
"clear-sparql-cache-endpoint": patch
---

Add optional, bounded metadata change tracking to diagnose missed cache invalidation across supported dataset types without publisher changes. Keep diagnostic state separate from purge checkpoints and retain the last good baseline when observation fails.

Add configurable structured logging while preserving familiar log wording for searches across old and new logs.
