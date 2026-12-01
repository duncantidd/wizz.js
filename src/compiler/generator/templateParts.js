// src/compiler/generator/templateParts.js
//
// Validation and source helpers for event directives and component tags,
// shared by the create (domGenerator), list (listScopes), hydration, and
// server generators. Kept apart from domGenerator so listScopes can use them
// without a circular require.
const { CODES, compilerDiagnostic } = require('../diagnostics.js');

/**
 * Validates an `on:` directive and returns its listener parts.
 * @param {Object} attribute - The `on:` attribute.
 * @param {WeakMap<Object, string>} handlerSources - Instrumented handler sources.
 * @returns {{eventName: string, handler: string}}
 */
function eventListenerParts(attribute, handlerSources) {
  const eventName = attribute.name.slice(3);
  const handlerExpression = attribute.value?.trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(eventName)) {
    throw compilerDiagnostic(CODES.generator.invalidEventDirective, `Invalid event directive '${attribute.name}'.`);
  }
  if (!handlerExpression) {
    throw compilerDiagnostic(CODES.generator.eventMissingHandler, `Event directive '${attribute.name}' requires a handler expression.`);
  }
  return { eventName, handler: handlerSources.get(attribute) ?? handlerExpression };
}

// Component attributes are props, not DOM attributes: imported component tags
// create no element, so native attribute semantics never apply to them.
// Static attributes pass their string, bare attributes pass `true`, dynamic
// attributes pass the evaluated expression.
function buildComponentPropsSource(node) {
  const entries = [];
  for (const attribute of node.attributes || []) {
    if (attribute.name === '__proto__') {
      throw compilerDiagnostic(CODES.generator.propAttributeNameInvalid, `'${attribute.name}' cannot be used as a prop name on <${node.name}>.`);
    }
    if (attribute.name.startsWith('on:')) {
      throw compilerDiagnostic(CODES.generator.eventOnComponent, `Event directive '${attribute.name}' is not supported on component <${node.name}>; component attributes become props.`);
    }
    if (attribute.dynamic) {
      entries.push(`${JSON.stringify(attribute.name)}: ${attribute.value}`);
    } else if (attribute.value === null) {
      entries.push(`${JSON.stringify(attribute.name)}: true`);
    } else {
      entries.push(`${JSON.stringify(attribute.name)}: ${JSON.stringify(attribute.value)}`);
    }
  }
  return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`;
}

module.exports = { eventListenerParts, buildComponentPropsSource };
