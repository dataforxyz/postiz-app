// Keep the real SDK worker bundle limited to the workflows under proof. The
// production index also exports unrelated workflows and makes this focused
// runtime bundle needlessly large.
export { postWorkflowV105 } from '../../src/workflows/post-workflows/post.workflow.v1.0.5';
export { postWorkflowV113 } from '../../src/workflows/post-workflows/post.workflow.v1.1.3';
