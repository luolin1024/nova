# Poc Article | Sample Journal

Poc Article: Notes from a Reading Session
-----------------------------------------

This sample article exists to verify the embedded browser viewport pipeline used by the annotation spike. The paragraph is deliberately plain so that a readability extractor can find the main content without heuristics failing.

Why selection matters
---------------------

Readers highlight the embedded browser viewport sentence while studying long documents, and the highlight must survive reopening the page. The overlay layer therefore draws rectangles over the selected client rectangles and serializes both a text quote selector and a text position selector for the annotation store.

Extraction pipeline
-------------------

A second spike extracts the live DOM with a readability parser, converts the cleaned HTML into markdown with a turndown converter, and writes the result next to the evidence folder. Nothing here is fetched from the network, which keeps the verification deterministic.
