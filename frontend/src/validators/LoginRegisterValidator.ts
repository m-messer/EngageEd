
export const validateEmail = (value: any) => {
    if (!value) {
        return "You must enter your email.";
    }

    const emailRegex = new RegExp(/^[a-z.-]+@[a-z.-]+\.[a-z]+$/i);

    if (!emailRegex.test(value)) {
        return "You must enter a valid email.";
    }

    return true;
};