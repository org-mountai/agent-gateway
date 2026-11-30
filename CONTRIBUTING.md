# Contributing

Keep the gateway core independent of any individual user, vendor, device or
knowledge-base layout. Deployment-specific behavior belongs in configuration or
an adapter.

For a functional change:

1. state the contract or runtime behavior being changed;
2. add a fake-runtime protocol test before involving a real model;
3. cover cancellation and failure paths where relevant;
4. never commit credentials, private prompts, message dumps or device data;
5. update the relevant document when a design decision changes.

A working text completion alone does not establish OpenAI compatibility.
Function calling, streaming and error behavior need explicit tests.
