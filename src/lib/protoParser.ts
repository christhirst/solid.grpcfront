import protobuf from "protobufjs";
import {
  isDescriptorMapField,
  isSyntheticMapEntryType,
} from "~/lib/grpcSchemaCodec";

export interface ProtoField {
  name: string;
  type: string;
  repeated: boolean;
  mapKey?: string;
  mapValue?: string;
  enumValues?: string[];
  optional?: boolean;
  oneof?: string;
}

export interface ProtoMethod {
  name: string;
  requestType: string;
  responseType: string;
  requestStream: boolean;
  responseStream: boolean;
}

export interface ProtoService {
  name: string;
  fullName: string;
  methods: ProtoMethod[];
}

export interface ParsedProto {
  package: string;
  services: ProtoService[];
  messageTypes: Record<string, ProtoField[]>;
}

function stripLeadingDot(name: string): string {
  return name.replace(/^\./, "");
}

function isProto3OptionalField(field: protobuf.Field): boolean {
  if ((field.options as any)?.proto3_optional === true) return true;
  if (
    field.partOf &&
    field.partOf.name.startsWith("_") &&
    field.partOf.fieldsArray.length === 1
  ) {
    return true;
  }
  return false;
}

/**
 * Parse a .proto file content string and extract services, methods, and message types.
 */
export function parseProtoContent(content: string): ParsedProto {
  const root = new protobuf.Root();
  const parsed = protobuf.parse(content, root, { keepCase: true });

  for (const imp of parsed.imports || []) {
    const commonDef = (protobuf as any).common?.get?.(imp);
    if (commonDef?.nested) {
      root.addJSON(commonDef.nested);
    }
  }

  try {
    root.resolveAll();
  } catch {
    // Allow partial parsing when custom external imports are not bundled in `content`.
  }

  const result = parseProtoRoot(root);
  if (parsed.package) {
    result.package = parsed.package;
  }
  return result;
}

export function parseProtoRoot(root: protobuf.Root): ParsedProto {
  const services: ProtoService[] = [];
  const messageTypes: Record<string, ProtoField[]> = {};
  let packageName = "";

  function walkNamespace(ns: protobuf.NamespaceBase, parentPath: string) {
    if (
      ns instanceof protobuf.Namespace &&
      (ns as any).name &&
      parentPath === "" &&
      !(ns instanceof protobuf.Root)
    ) {
      const candidate = stripLeadingDot(ns.fullName);
      if (candidate !== "google" && ns.nestedArray.length > 0) {
        packageName = candidate;
      }
    }

    for (const child of ns.nestedArray) {
      if (child instanceof protobuf.Service) {
        const fullName = stripLeadingDot(child.fullName);
        if (!packageName && fullName.includes(".")) {
          const derivedPkg = fullName.slice(0, fullName.lastIndexOf("."));
          if (!derivedPkg.startsWith("google.")) {
            packageName = derivedPkg;
          }
        }

        const service: ProtoService = {
          name: child.name,
          fullName,
          methods: [],
        };

        for (const method of child.methodsArray) {
          service.methods.push({
            name: method.name,
            requestType: method.resolvedRequestType
              ? stripLeadingDot(method.resolvedRequestType.fullName)
              : method.requestType,
            responseType: method.resolvedResponseType
              ? stripLeadingDot(method.resolvedResponseType.fullName)
              : method.responseType,
            requestStream: method.requestStream || false,
            responseStream: method.responseStream || false,
          });
        }

        services.push(service);
      }

      if (child instanceof protobuf.Type) {
        if (!isSyntheticMapEntryType(child)) {
          const fields: ProtoField[] = [];

          for (const field of child.fieldsArray) {
            const f: ProtoField = {
              name: field.name,
              type: field.resolvedType
                ? stripLeadingDot(field.resolvedType.fullName)
                : field.type,
              repeated: field.repeated || false,
            };

            if (field instanceof protobuf.MapField) {
              f.mapKey = field.keyType;
              f.mapValue = field.resolvedType
                ? stripLeadingDot(field.resolvedType.fullName)
                : field.type;
              f.repeated = false;
            } else if (isDescriptorMapField(field)) {
              const entryType = field.resolvedType as protobuf.Type;
              const keyField = entryType.fields.key;
              const valField = entryType.fields.value;
              f.repeated = false;
              f.mapKey = keyField.type;
              f.mapValue = valField.resolvedType
                ? stripLeadingDot(valField.resolvedType.fullName)
                : valField.type;
            }

            if (field.resolvedType instanceof protobuf.Enum) {
              f.enumValues = Object.keys(field.resolvedType.values);
            }

            if (isProto3OptionalField(field)) {
              f.optional = true;
            } else if (field.partOf) {
              f.oneof = field.partOf.name;
            }

            fields.push(f);
          }

          messageTypes[child.name] = fields;
          messageTypes[stripLeadingDot(child.fullName)] = fields;
        }
      }

      if (child instanceof protobuf.Namespace) {
        walkNamespace(child, child.fullName);
      }
    }
  }

  walkNamespace(root, "");

  return { package: packageName, services, messageTypes };
}

function defaultValueForField(
  field: ProtoField,
  messageTypes: Record<string, ProtoField[]>,
  visited: Set<string>
): any {
  if (field.enumValues && field.enumValues.length > 0) {
    return field.enumValues[0];
  }

  const normalizedType = stripLeadingDot(field.type);

  switch (normalizedType) {
    case "string":
    case "bytes":
    case "google.protobuf.Timestamp":
    case "google.protobuf.FieldMask":
    case "google.protobuf.StringValue":
    case "google.protobuf.BytesValue":
      return "";
    case "google.protobuf.Duration":
      return "0s";
    case "bool":
    case "google.protobuf.BoolValue":
      return false;
    case "int32":
    case "int64":
    case "uint32":
    case "uint64":
    case "sint32":
    case "sint64":
    case "fixed32":
    case "fixed64":
    case "sfixed32":
    case "sfixed64":
    case "google.protobuf.Int32Value":
    case "google.protobuf.UInt32Value":
    case "google.protobuf.Int64Value":
    case "google.protobuf.UInt64Value":
      return 0;
    case "float":
    case "double":
    case "google.protobuf.FloatValue":
    case "google.protobuf.DoubleValue":
      return 0.0;
    case "google.protobuf.Struct":
    case "google.protobuf.Empty":
      return {};
    case "google.protobuf.ListValue":
      return [];
    case "google.protobuf.Value":
      return null;
    default:
      if (messageTypes[field.type]) {
        return generateSkeleton(messageTypes, field.type, visited);
      }
      if (messageTypes[normalizedType]) {
        return generateSkeleton(messageTypes, normalizedType, visited);
      }
      return null;
  }
}

/**
 * Generate a JSON skeleton object for a given message type name.
 */
export function generateSkeleton(
  messageTypes: Record<string, ProtoField[]>,
  typeName: string,
  ancestors: Set<string> = new Set()
): Record<string, any> {
  const normalizedRoot = stripLeadingDot(typeName);
  const fields = messageTypes[typeName] || messageTypes[normalizedRoot];
  if (!fields || ancestors.has(typeName) || ancestors.has(normalizedRoot)) return {};
  const visited = new Set(ancestors);
  visited.add(typeName);
  visited.add(normalizedRoot);

  const obj: Record<string, any> = {};

  for (const field of fields) {
    if (field.mapKey) {
      obj[field.name] = {};
    } else if (field.repeated) {
      const normalizedType = stripLeadingDot(field.type);
      const isMessageField =
        !field.enumValues &&
        Boolean(messageTypes[field.type] || messageTypes[normalizedType]) &&
        !normalizedType.startsWith("google.protobuf.");
      if (isMessageField && !visited.has(field.type) && !visited.has(normalizedType)) {
        const targetType = messageTypes[field.type] ? field.type : normalizedType;
        obj[field.name] = [generateSkeleton(messageTypes, targetType, visited)];
      } else {
        obj[field.name] = [];
      }
    } else {
      obj[field.name] = defaultValueForField(field, messageTypes, visited);
    }
  }

  return obj;
}
