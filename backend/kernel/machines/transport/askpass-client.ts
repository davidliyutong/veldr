// The `ssh-askpass` command: what ssh on the hub's host runs to ask for a
// password, a key's passphrase or another answer during a sign-in the hub
// started (askpass.ts). Re-exported from the shared SSH askpass module.
export {
  ASKPASS_CMD,
  ASKPASS_SOCK,
  ASKPASS_TOKEN,
  askpassCommand,
  type AskpassReply,
  type AskpassRequest,
} from '#shared/lib/sshAskpass.ts';
