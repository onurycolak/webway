// Value import + instantiation: runtime imports/uses edges to Widget, plus makeWidget -> Widget via `new`.
import { Widget } from './types'

export const makeWidget = (): Widget => new Widget()
