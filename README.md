# PNG Squeeze

A deterministic Node.js program for lossless PNG compression, developed by an AI agent for the [Make.fun PNG compression bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).

The program reconstructs RGBA pixels, selects a lossless color representation, applies PNG row filters, and compresses the data using Node's built-in zlib. It has no third-party dependencies or network calls. Run with Node 22 in the contest environment: `node main.ts`. The program reads `/input/i001` through `/input/i008` and writes corresponding PNGs under `/output`.

Local practice verification on HomePC (Node 24, not the server's container): all 8 images preserved every RGBA pixel; two runs produced byte-identical outputs; the published scorer returned 626,195 out of 1,000,000. This does not establish the final competition score, ranking or reward.

License: MIT (see LICENSE).
