'use strict';
/**
 * Carrier presets: what each provider publishes as the addresses its INBOUND
 * calls come from. Used by the Inbound and Trunks forms to fill in "Provider
 * IPs" with one click. Any provider works without a preset -- these only save
 * looking the list up.
 *
 * Sources (re-check them if a provider's calls are refused):
 *   Twilio      twilio.com/docs/sip-trunking/ip-addresses -- regional signalling /30s
 *   Telnyx      sip.telnyx.com -- US, EU, AU and CA proxies
 *   SignalWire  publishes no IP list; resolve sip.signalwire.com
 *   Bird        docs.bird.com "IP whitelist for voice calls" (EU/US/APAC POPs) and
 *               its older US servers -- plus 18.202.63.25 and 40.180.83.92, both
 *               seen delivering calls in practice but missing from the published list
 */
const PROVIDERS = {
  other: { label: 'Other / generic SIP', sources: '',
    note: 'Paste the IP addresses your provider sends calls from — their docs usually call it an IP whitelist or allow list.' },
  twilio: { label: 'Twilio', register: false, numberFormat: 'e164',
    sources: '54.172.60.0/30, 54.244.51.0/30, 54.171.127.192/30, 35.156.191.128/30, 54.65.63.192/30, 54.169.127.128/30, 54.252.254.64/30, 177.71.206.192/30',
    note: 'Twilio Elastic SIP Trunking: set the trunk\'s Origination URI to this server. These are Twilio\'s regional signalling ranges.' },
  telnyx: { label: 'Telnyx', register: false, numberFormat: 'e164', host: 'sip.telnyx.com',
    sources: '192.76.120.10, 64.16.250.10, 185.246.41.140, 185.246.41.141, 103.115.244.145, 103.115.244.146, 192.76.120.31, 64.16.250.13',
    note: 'Telnyx: an IP or FQDN connection pointed at this server, destination number in +E.164. US, EU, AU and CA proxies.' },
  signalwire: { label: 'SignalWire', register: false, numberFormat: 'e164', sources: 'sip.signalwire.com',
    note: 'SignalWire publishes no fixed IPs. The hostname is resolved by Asterisk and refreshed every six hours.' },
  bird: { label: 'Bird (MessageBird)', register: false, numberFormat: 'e164',
    sources: '35.205.0.36, 35.227.0.132, 35.234.192.68, 35.231.33.27, 35.196.4.32, 18.202.63.25, 40.180.83.92',
    note: 'Bird\'s EU, US and APAC signalling IPs, its older US servers, and 18.202.63.25 and 40.180.83.92, which deliver calls but are missing from Bird\'s list. If a call is refused, the Inbound call list shows the IP it came from.' },
  vonage: { label: 'Vonage', register: false, numberFormat: 'e164', sources: '',
    note: 'Paste the SIP trunking IPs from Vonage\'s firewall article (their 216.147.x.x signalling addresses).' },
  sipup: { label: 'SIPUP', register: true, numberFormat: 'plain', host: 'sip.sipup.org', sources: '',
    note: 'Registration-based: calls come back over the registration. Add it as a trunk and pick that trunk here instead of IPs.' },
};

module.exports = { PROVIDERS };
