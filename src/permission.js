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
  const formatArgs = (args) => {
    const permissions = definition.parameters?.properties?.sandbox_permissions;
    return Array.isArray(permissions?.enum) && !permissions.enum.includes('read-only')
      ? presentationArgs(args)
      : args;
  };

  // PTC derives descriptions and parameters from its current runtime. Retain
  // native getters and compute the extra enum value whenever schema is read.
  const wrapped = Object.create(Object.getPrototypeOf(definition), {
    ...Object.getOwnPropertyDescriptors(definition),
    parameters: {
      enumerable: true,
      configurable: true,
      get() {
        const parameters = definition.parameters;
        const permissions = parameters?.properties?.sandbox_permissions;
        if (!Array.isArray(permissions?.enum) || permissions.enum.includes('read-only')) return parameters;
        return {
          ...parameters,
          properties: {
            ...parameters.properties,
            sandbox_permissions: {
              ...permissions,
              enum: [...permissions.enum, 'read-only'],
            },
          },
        };
      },
    },
    execute: {
      enumerable: true,
      configurable: true,
      writable: true,
      async value(args, exec) {
        if (hasSandboxPermissionsEnum(definition) && isPermissionRequest(args)) {
          const target = exec.agent === undefined ? {} : { session: exec.agent.session };
          const effectiveLevel = PERMISSION_LEVELS.get(sandboxPolicy.resolve(target).mode);
          if (effectiveLevel !== undefined && PERMISSION_LEVELS.get(args.sandbox_permissions) <= effectiveLevel) {
            return definition.execute(withoutPermission(args), exec);
          }
        }
        return definition.execute(args, exec);
      },
    },
    ...(definition.presentCall && {
      presentCall: {
        enumerable: true,
        configurable: true,
        writable: true,
        value: (args) => definition.presentCall(formatArgs(args)),
      },
    }),
    ...(definition.presentResult && {
      presentResult: {
        enumerable: true,
        configurable: true,
        writable: true,
        value: (args, result) => definition.presentResult(formatArgs(args), result),
      },
    }),
  });
  WRAPPED_DEFINITIONS.add(wrapped);
  return wrapped;
}
