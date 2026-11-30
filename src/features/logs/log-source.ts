// Native messages can start with a connection ID and duration before the logger tag.
const logContext = String.raw`(?:(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL|PANIC)(?:\[\d+\])? )?(?:\[\d+ [\d.ms]+\] )?`;
const loggerPrefix = new RegExp(`^${logContext}(dns|inbound|outbound|router)[:/]`);

export function logSource(text: string) {
  return loggerPrefix.exec(text)?.[1] ?? "other";
}

const numericEndpoint = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|\[[0-9a-f:.]{2,45}\]):[1-9][0-9]{0,4}$/i;

export function isLogSourceEndpoint(address: string) {
  if (numericEndpoint.exec(address)?.[0] !== address) return false;
  try {
    new URL(`http://${address}`);
    return true;
  } catch {
    return false;
  }
}

const sourceLoggerPrefix = new RegExp(String.raw`^${logContext}(inbound/[\w.-]+|endpoint/(?:wireguard|tailscale|openconnect|openvpn))\[`);
// The core does not escape bracketed labels. Stop at the first message delimiter.
const sourceLoggerTag = /^(?:(?!\]: )[^\r\n])*\]: /;
const inboundMessagePrefix = /^(?:\[(?:(?!\] )[^\r\n])*\] )?inbound (?:packet )?connection from /;
const endpointMessagePrefix = /^inbound (?:packet )?connection from /;

export function matchesLogSourceAddress(text: string, address: string) {
  const prefix = sourceLoggerPrefix.exec(text);
  if (!prefix) return false;
  const rest = text.slice(prefix[0].length);
  const tag = sourceLoggerTag.exec(rest)?.[0];
  if (!tag) return false;
  const body = rest.slice(tag.length);
  const messagePrefix = prefix[1].startsWith("inbound/") ? inboundMessagePrefix : endpointMessagePrefix;
  const statement = messagePrefix.exec(body)?.[0];
  return statement !== undefined && body.slice(statement.length) === address;
}
