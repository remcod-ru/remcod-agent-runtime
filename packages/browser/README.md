# Browser

The Phase 5 browser provider-neutral contract is implemented in the private
[`@remcod/computer` package](../computer/README.md), shared with the computer
contract. The interfaces are distinct: browser operations use observed DOM or
accessibility element references and navigation origins, whereas computer
operations use screenshots and bounded pointer coordinates.

This directory remains a placeholder for concrete isolated browser providers.
No Chromium integration, real website automation, external network handling or
browser takeover is claimed by the synthetic contract implementation.
