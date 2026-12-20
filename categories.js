// Video dating categories. People are only matched with others in the same category.
//
// Edit this list to rename, add or remove categories. `id` is stored in reports, so keep it stable.
// explicit: true  -> nudity and sexual content are allowed. People must confirm they want this before
//                    joining. Set EXPLICIT_CATEGORIES=off to hide every explicit category.
// explicit: false -> clothes stay on. "Nudity in a no-nudity category" is a report reason there.
module.exports = [
  {
    id: 'chat',
    icon: '💬',
    name: 'Just chatting',
    description: 'Get to know each other. Clothes stay on.',
    explicit: false,
  },
  {
    id: 'flirty',
    icon: '😏',
    name: 'Flirty',
    description: 'Playful and suggestive, but no nudity.',
    explicit: false,
  },
  {
    id: 'spicy',
    icon: '🔥',
    name: 'Spicy',
    description: 'Nudity and sexual content allowed between consenting adults.',
    explicit: true,
  },
  {
    id: 'kink',
    icon: '⛓️',
    name: 'Kink-friendly',
    description: 'Open about kinks and fetishes. Talk about limits first.',
    explicit: true,
  },
];
