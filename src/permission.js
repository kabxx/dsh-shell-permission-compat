const PERMISSION_LEVELS = new Map([
  ['read-only', 0],
  ['workspace-write', 1],
  ['danger-full-access', 2],
]);
const WRAPPED_DEFINITIONS = new WeakSet();

function withoutPermission(args) {
  const { sandbox_permissions, justification, ...rest } = args;
  return rest;
}

function isPermissionRequest(args) {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    && PERMISSION_LEVELS.has(args.sandbox_permissions)
    && (args.justification === undefined || typeof args.justification === 'string');
}

function presentationArgs(args) {
  // Native presenters validate replayed arguments against the original enum.
  return isPermissionRequest(args) && args.sandbox_permissions === 'read-only' ? withoutPermission(args) : args;
}

export function hasSandboxPermissionsEnum(definition) {
  return Array.isArray(definition?.parameters?.properties?.sandbox_permissions?.enum);
}

export function withPermissionCompatibility(definition, sandboxPolicy) {
  if (!hasSandboxPermissionsEnum(definition) || WRAPPED_DEFINITIONS.has(definition)) return definition;
  const properties = definition.parameters.properties;
  const permissions = properties.sandbox_permissions;
  const addedReadOnly = !permissions.enum.includes('read-only');
  const enumValues = addedReadOnly ? [...permissions.enum, 'read-only'] : permissions.enum;
  const formatArgs = (args) => (addedReadOnly ? presentationArgs(args) : args);

  const wrapped = {
    ...definition,
    parameters: {
      ...definition.parameters,
      properties: {
        ...properties,
        sandbox_permissions: {
          ...permissions,
          enum: enumValues,
        },
      },
    },
    async execute(args, exec) {
      if (isPermissionRequest(args)) {
        const target = exec.agent === undefined ? {} : { session: exec.agent.session };
        const effectiveLevel = PERMISSION_LEVELS.get(sandboxPolicy.resolve(target).mode);
        if (effectiveLevel !== undefined && PERMISSION_LEVELS.get(args.sandbox_permissions) <= effectiveLevel) {
          return definition.execute(withoutPermission(args), exec);
        }
      }
      return definition.execute(args, exec);
    },
    ...(definition.presentCall && {
      presentCall: (args) => definition.presentCall(formatArgs(args)),
    }),
    ...(definition.presentResult && {
      presentResult: (args, result) => definition.presentResult(formatArgs(args), result),
    }),
  };
  WRAPPED_DEFINITIONS.add(wrapped);
  return wrapped;
}
