// Audible marketplaces and their catalog locales.

interface Region {
	strings: {
		[key: string]: string
	}
	locale: string
	tld: string
}

export interface Regions {
	[key: string]: Region
}

const chapterName = 'Chapter'

// https://help.audible.com/s/article/what-is-an-audible-marketplace-and-which-is-best-for-me
export const regions: Regions = {
	au: { strings: { chapterName }, locale: 'en-AU', tld: 'com.au' },
	ca: { strings: { chapterName }, locale: 'en-CA', tld: 'ca' },
	de: { strings: { chapterName: 'Kapitel' }, locale: 'de-DE', tld: 'de' },
	es: { strings: { chapterName: 'Capítulo' }, locale: 'es-ES', tld: 'es' },
	fr: { strings: { chapterName: 'Chapitre' }, locale: 'fr-FR', tld: 'fr' },
	in: { strings: { chapterName }, locale: 'en-IN', tld: 'in' },
	it: { strings: { chapterName: 'Capitolo' }, locale: 'it-IT', tld: 'it' },
	jp: { strings: { chapterName: '章' }, locale: 'ja-JP', tld: 'co.jp' },
	us: { strings: { chapterName }, locale: 'en-US', tld: 'com' },
	uk: { strings: { chapterName }, locale: 'en-GB', tld: 'co.uk' }
}

// Regex should only match 2-letter lowercase ISO 3166-1 alpha-2 country codes
export const regionRegex = '^[a-z]{2}$'
