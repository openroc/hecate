
module.exports = {
    "root": true,
    "extends": ["plugin:vue/base"],
    "plugins": ["vue", "html"],
    "env": {
        "es6": true,
        "node": true,
        "browser": true,
    },
    // "parserOptions": {
    //     "parser": "babel-eslint",
    //     "sourceType": "module",
    //     "ecmaVersion": 8,
    //     "ecmaFeatures": {
    //         "jsx": false, // "experimentalObjectRestSpread": true
    //     },
    // },
    "globals": {
        __static: 'readonly',
    },
};