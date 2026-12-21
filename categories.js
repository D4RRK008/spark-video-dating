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
  {
    id: 'curvy',
    icon: '🍑',
    name: 'BBW & curvy',
    description: 'Big, beautiful and curvy bodies, and the people who love them.',
    explicit: true,
  },
  {
    id: 'chubby',
    icon: '🧸',
    name: 'Chubby',
    description: 'Chubby guys and girls, and their admirers.',
    explicit: true,
  },
  {
    id: 'slim',
    icon: '🌿',
    name: 'Slim & skinny',
    description: 'Slim and skinny bodies, and the people into them.',
    explicit: true,
  },
  {
    id: 'muscle',
    icon: '💪',
    name: 'Muscle & fit',
    description: 'Gym bodies, muscles and athletes.',
    explicit: true,
  },
  {
    id: 'bigcock',
    icon: '🍆',
    name: 'Big cock',
    description: 'Well-endowed guys, and the people who want to see them.',
    explicit: true,
  },
  {
    id: 'smallcock',
    icon: '🤏',
    name: 'Small cock',
    description: 'Small and proud, and the people who are into it.',
    explicit: true,
  },
  {
    id: 'mature',
    icon: '🍷',
    name: 'Mature 40+',
    description: 'Experienced adults over 40, and their admirers.',
    explicit: true,
  },
  {
    id: 'milf',
    icon: '💋',
    name: 'MILF',
    description: 'Confident moms and mature women, and the people who love them.',
    explicit: true,
  },
  {
    id: 'trans',
    icon: '⚧️',
    name: 'Trans & admirers',
    description: 'Trans and nonbinary people, and the people who love them.',
    explicit: true,
  },
  {
    id: 'couples',
    icon: '👫',
    name: 'Couples',
    description: 'Couples on cam together, for singles or other couples.',
    explicit: true,
  },
  {
    id: 'feet',
    icon: '🦶',
    name: 'Feet',
    description: 'Foot fans and people happy to show off.',
    explicit: true,
  },
];
