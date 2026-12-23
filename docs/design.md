# How MesLAN works

## The network

MesLAN speaks the IP Messenger protocol on port 2425. Small UDP packets announce people and carry messages. TCP carries files.

- **Finding people.** On start, MesLAN broadcasts an entry packet, and everyone who hears it answers. Another broadcast says goodbye.
- **Delivery.** The receiver confirms each message. Without a confirmation the sender tries four times, then shows the message as not delivered.
- **Files.** A message lists what is on offer. The receiver connects back to fetch what they want, and only the people the message was sent to are served.

## Encryption

MesLAN uses the scheme from the original protocol, so it can work with other apps that support it.

- Each installation has its own RSA-2048 key. A fingerprint of it is part of the user name on the network, which ties the name to the key.
- Every message has a fresh AES-256 key, locked with the receiver's public key. The sender signs the message.
- File transfers are encrypted with a one-time AES-256 key that the receiver sends inside a signed, encrypted request.

Between MesLAN users, the signed part of each message also names the receiver and the message number. A message therefore cannot be passed on to someone else, or repeated, as if it had just been sent.

## Group chats

The protocol has no groups. MesLAN sends a group message to each member and adds the group's name and members inside the encrypted part. Other apps ignore the addition and show an ordinary message.

## Security

Protected between people whose apps support encryption:

- Others on the network cannot read or change messages and files.
- The first key seen for a person is remembered. If the same name returns with another key, or with none, MesLAN shows a warning, keeps it out of the existing chat and refuses to send until you confirm it.
- File names from the network are cleaned, existing files are never replaced, and downloads are never opened automatically.

Not protected:

- **The first contact is taken on trust.** To be sure, compare the fingerprint in Settings in person.
- **Names, online status and who talks to whom** are visible on the network.
- **Apps without encryption** exchange readable messages. MesLAN marks those chats.
- **Saved chats** are ordinary files in your user folder.
- **Old messages, if a private key is stolen.** The scheme has no forward secrecy.

## The app

The networking core is plain TypeScript with no interface, so tests can run several copies in one process. The window is an isolated web page that can only call a short list of functions in the main process.
