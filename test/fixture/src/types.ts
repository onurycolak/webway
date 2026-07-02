// Widget is referenced two ways: a type-only import (consumer-t) and a value import + `new` (news).
// It is instantiated but never invoked — the NewExpression calls edge is what keeps that visible.
export class Widget {}
