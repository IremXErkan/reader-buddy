import { Fragment } from 'react';
import { t } from '/frontend/src/i18n/index.js';

/** The text of a dictionary key with an element in place of each {name}. An element keeps its place in the page when the language changes. */
export function RichText({ id, parts }) {
    return t(id).split(/\{(\w+)\}/u).map((piece, index) => (
        index % 2 ? <Fragment key={piece}>{parts[piece]}</Fragment> : piece
    ));
}
