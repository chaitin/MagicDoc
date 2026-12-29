// The server sends people in account order. Resolve palette collisions in that
// order so the header, both editors and all clients agree on the same colors.
const palette = [
  '#2765bd', '#a43d79', '#07796e', '#a14d17', '#7448bd', '#297242',
  '#be3853', '#146e96', '#89538c', '#846115', '#4b59ba', '#965040',
];

export function peerColors(people) {
  const colors = new Map();
  const used = new Set();
  for (const {id} of people) {
    let index = colorIndex(id);
    while (used.has(index)) index = (index + 1) % palette.length;
    colors.set(id, palette[index]);
    used.add(index);
    if (used.size === palette.length) used.clear();
  }
  return colors;
}

function colorIndex(id) {
  return (parseInt(id.slice(0, 6), 16) || 0) % palette.length;
}

export function stylePeer(peer, colors) {
  const client = peer.client || peer.clientID;
  const color = colors.get(peer.id) || palette[colorIndex(peer.id || client)];
  return {...peer, color, key:JSON.stringify([client, peer.name, color])};
}
