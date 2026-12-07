// Minimal stand-in for the parts of n8n-workflow the node uses at runtime.
export const NodeConnectionTypes = { Main: 'main' };
// Like n8n's: wrapping a NodeOperationError hands back the same error; the description comes from the options.
export class NodeOperationError extends Error {
  constructor(node, message, options = {}) {
    if (message instanceof NodeOperationError) return message;
    super(message instanceof Error ? message.message : message);
    this.node = node; this.options = options; this.description = options.description;
  }
}
export class NodeApiError extends Error {
  constructor(node, response, options = {}) { super(options.message || response?.message || 'API error'); this.node = node; this.response = response; this.options = options; }
}
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
