/** Island names for the map: [name, latitude, longitude, size]. size 1 = shown from zoom 3.2, 2 = from zoom 4.6, 3 = from zoom 6. */
export const ISLANDS: [string, number, number, 1 | 2 | 3][] = [
  // Canary Islands
  ['Gran Canaria', 27.96, -15.6, 1], ['Tenerife', 28.29, -16.55, 1], ['Lanzarote', 29.04, -13.63, 2], ['Fuerteventura', 28.36, -14.05, 2],
  ['La Palma', 28.68, -17.86, 2], ['La Gomera', 28.1, -17.11, 3], ['El Hierro', 27.74, -18.0, 3],
  // Madeira and Azores
  ['Madeira', 32.75, -16.97, 1], ['Porto Santo', 33.07, -16.34, 3],
  ['São Miguel', 37.78, -25.5, 2], ['Terceira', 38.72, -27.2, 3], ['Faial', 38.58, -28.7, 3], ['Flores', 39.45, -31.2, 3],
  // Cape Verde
  ['Santo Antão', 17.07, -25.17, 2], ['São Vicente', 16.85, -24.98, 2], ['São Nicolau', 16.6, -24.28, 3], ['Sal', 16.75, -22.93, 2],
  ['Boa Vista', 16.1, -22.8, 2], ['Maio', 15.2, -23.17, 3], ['Santiago', 15.08, -23.62, 2], ['Fogo', 14.95, -24.4, 3], ['Brava', 14.85, -24.7, 3],
  // Caribbean
  ['Barbados', 13.19, -59.54, 1], ['St Lucia', 13.91, -60.98, 1], ['Martinique', 14.64, -61.0, 1], ['Dominica', 15.42, -61.35, 2],
  ['Guadeloupe', 16.25, -61.55, 2], ['Antigua', 17.08, -61.8, 2], ['Barbuda', 17.63, -61.78, 3], ['St Vincent', 13.25, -61.2, 2],
  ['Grenada', 12.12, -61.68, 2], ['Trinidad', 10.69, -61.22, 2], ['Tobago', 11.25, -60.68, 3], ['St Kitts', 17.33, -62.75, 3],
  ['Montserrat', 16.74, -62.19, 3], ['St Martin', 18.06, -63.05, 3], ['Anguilla', 18.22, -63.06, 3], ['Puerto Rico', 18.22, -66.5, 1],
  ['Hispaniola', 19.0, -70.7, 1], ['Cuba', 21.5, -79.0, 1], ['Jamaica', 18.1, -77.3, 1], ['Bermuda', 32.3, -64.75, 2],
];
