// Interests people can add to their profile (up to MAX). Video dating prefers people with shared interests.
// `id` is stored in the database, so keep it stable; change the icon or name freely.
const LIST = [
  { id: 'music', icon: '🎵', name: 'Music' },
  { id: 'gaming', icon: '🎮', name: 'Gaming' },
  { id: 'fitness', icon: '💪', name: 'Fitness' },
  { id: 'travel', icon: '✈️', name: 'Travel' },
  { id: 'food', icon: '🍜', name: 'Food' },
  { id: 'movies', icon: '🎬', name: 'Movies & TV' },
  { id: 'anime', icon: '🍥', name: 'Anime' },
  { id: 'books', icon: '📚', name: 'Books' },
  { id: 'art', icon: '🎨', name: 'Art' },
  { id: 'dance', icon: '💃', name: 'Dancing' },
  { id: 'nightlife', icon: '🍸', name: 'Nightlife' },
  { id: 'outdoors', icon: '🏕️', name: 'Outdoors' },
  { id: 'pets', icon: '🐾', name: 'Pets' },
  { id: 'sports', icon: '⚽', name: 'Sports' },
  { id: 'tech', icon: '💻', name: 'Tech' },
  { id: 'fashion', icon: '👗', name: 'Fashion' },
  { id: 'cooking', icon: '🧑‍🍳', name: 'Cooking' },
  { id: 'cars', icon: '🏎️', name: 'Cars' },
  { id: 'yoga', icon: '🧘', name: 'Yoga' },
  { id: 'cosplay', icon: '🎭', name: 'Cosplay' },
  { id: 'lgbtq', icon: '🏳️‍🌈', name: 'LGBTQ+' },
  { id: 'kinks', icon: '⛓️', name: 'Kinks' },
  { id: 'romance', icon: '🌹', name: 'Romance' },
  { id: 'casual', icon: '😉', name: 'Something casual' },
];
module.exports = { LIST, MAX: 5, byId: id => LIST.find(i => i.id === id) };
