#!/usr/bin/env node
// Retired legacy writer. Keep this fail-closed entrypoint so setup overwrites
// installed copies; never open a listener, read configuration, or touch data.
console.error('whiteboard legacy writer retired; use the unified service');
process.exitCode=1;
